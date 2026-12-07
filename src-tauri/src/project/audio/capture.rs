//! CoreAudio route and ownership for a session that opens hardware input.

use super::{channel_plan, ChannelPlan, DeviceCapability};
use crate::project::children::ChildRegistry;
use crate::project::desktop_devices::{device_object, device_object_checked};
use crate::project::manifest::ScsynthConfig;
use block2::RcBlock;
use cpal::traits::{DeviceTrait, HostTrait};
use objc2::runtime::Bool;
use objc2_core_audio::*;
use objc2_core_audio_types::AudioStreamBasicDescription;
use objc2_core_foundation::{CFArray, CFDictionary, CFNumber, CFRetained, CFString, CFType};
use objc2_foundation::NSString;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::ffi::CStr;
use std::fs::{self, File};
use std::mem::{size_of, MaybeUninit};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::ptr::NonNull;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

const UID_PREFIX: &str = "com.xo-xn.pnds-app.audio.";
const RECORD_DIR: &str = "audio-aggregates";
const SETTLE_TIMEOUT: Duration = Duration::from_secs(2);
const SETTLE_POLL: Duration = Duration::from_millis(25);

#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AudioInputDevice {
    pub uid: String,
    pub name: String,
    pub max_input_channels: u32,
}

pub fn list_input_devices(sample_rate: u32) -> Result<Vec<AudioInputDevice>, String> {
    let host = cpal::default_host();
    Ok(host
        .input_devices()
        .map_err(|error| format!("Failed to enumerate audio inputs: {error}"))?
        .filter_map(|device| {
            let uid = device.id().ok()?.id().to_owned();
            if is_managed_uid(&uid) {
                return None;
            }
            let configs = device.supported_input_configs().ok()?;
            Some(AudioInputDevice {
                uid,
                name: device.description().ok()?.name().to_owned(),
                max_input_channels: super::select_max_channels(
                    configs.map(|r| (r.min_sample_rate(), r.max_sample_rate(), r.channels())),
                    sample_rate,
                ),
            })
        })
        .collect())
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SessionAudioInput {
    pub uid: String,
    pub name: String,
}

pub(crate) struct CaptureRoute {
    pub input: SessionAudioInput,
    pub plan: ChannelPlan,
    pub identity: CaptureIdentity,
    // Kept until the supervised scsynth has exited or its durable record takes over.
    aggregate: Option<OwnedAggregate>,
}

#[derive(Clone)]
pub(crate) struct CaptureIdentity {
    pub engine_name: String,
    engine_uid: String,
    engine: u32,
    input: u32,
    input_uid: String,
    output: u32,
    output_uid: String,
    rate: u32,
    input_layout: Vec<(u32, u32)>,
    output_layout: Vec<(u32, u32)>,
}

impl CaptureIdentity {
    pub(crate) fn verify(&self) -> Result<(), String> {
        let is_connected = [
            (&self.input_uid, self.input),
            (&self.output_uid, self.output),
            (&self.engine_uid, self.engine),
        ]
        .into_iter()
        .all(|(uid, device)| {
            device_object(uid) == Some(device)
                && scalar::<u32>(device, kAudioDevicePropertyDeviceIsAlive) == Some(1)
        });
        if !is_connected {
            return Err("audio.errors.deviceDisconnected".into());
        }
        if [self.engine, self.input, self.output]
            .into_iter()
            .any(|id| {
                scalar::<f64>(id, kAudioDevicePropertyNominalSampleRate)
                    != Some(f64::from(self.rate))
            })
        {
            return Err(format!("audio.errors.sampleRate: {} Hz", self.rate));
        }
        if hal_string(self.engine, kAudioObjectPropertyName).as_deref()
            != Some(self.engine_name.as_str())
        {
            return Err("audio.errors.routeChanged".into());
        }
        let pair_is_active = self.input == self.output
            || (active_pair(self.engine, self.input, self.output)
                && ordered_members(self.engine, &self.input_uid, &self.output_uid)
                && hal_string(self.engine, kAudioAggregateDevicePropertyMainSubDevice).as_deref()
                    == Some(self.output_uid.as_str()));
        if !pair_is_active
            || stream_layout(self.engine, kAudioObjectPropertyScopeInput)? != self.input_layout
            || stream_layout(self.engine, kAudioObjectPropertyScopeOutput)? != self.output_layout
        {
            return Err("audio.errors.routeChanged".into());
        }
        Ok(())
    }
}

impl CaptureRoute {
    pub(crate) fn aggregate_marker(&self) -> Option<String> {
        self.aggregate.as_ref().map(|aggregate| aggregate.name())
    }
}

pub(crate) fn open(
    app_data_dir: &Path,
    input_uid: &str,
    output: &DeviceCapability,
    project_channels: u32,
    inputs: u32,
    config: &ScsynthConfig,
    cancelled: impl Fn() -> bool,
) -> Result<Option<CaptureRoute>, String> {
    let rate = config.sample_rate;
    let input = resolve_input(input_uid, inputs, rate)?;
    let (input_id, output_id, output_uid) = resolve_devices(input_uid, output)?;
    if !microphone_access(&cancelled)? || cancelled() {
        return Ok(None);
    }
    // Resolve the UIDs again after the permission dialog; devices can change while it is open.
    if device_object(input_uid) != Some(input_id) || device_object(&output_uid) != Some(output_id) {
        return Err("audio.errors.routeChanged".into());
    }

    let (engine_uid, engine_name, aggregate) = if input_id == output_id {
        super::require_unique_engine_device_name(&output.name)?;
        (output_uid.clone(), output.name.clone(), None)
    } else {
        let mut lease = OwnedAggregate::reserve(app_data_dir)?;
        let name = lease.name();
        create_aggregate(&lease.uid, &name, input_uid, &output_uid)?;
        lease.created = true;
        (lease.uid.clone(), name, Some(lease))
    };

    let deadline = Instant::now() + SETTLE_TIMEOUT;
    let engine = loop {
        if cancelled() {
            return Ok(None);
        }
        if let Some(engine) = device_object(&engine_uid) {
            if input_id == output_id
                || (active_pair(engine, input_id, output_id)
                    && ordered_members(engine, input_uid, &output_uid))
            {
                break engine;
            }
        }
        if Instant::now() >= deadline {
            return Err("audio.errors.aggregate".into());
        }
        thread::sleep(SETTLE_POLL);
    };
    set_rate(engine, rate)?;
    let deadline = Instant::now() + SETTLE_TIMEOUT;
    loop {
        if cancelled() {
            return Ok(None);
        }
        if [engine, input_id, output_id].into_iter().all(|id| {
            scalar::<f64>(id, kAudioDevicePropertyNominalSampleRate) == Some(f64::from(rate))
        }) {
            break;
        }
        if Instant::now() >= deadline {
            return Err(format!("audio.errors.sampleRate: {rate} Hz"));
        }
        thread::sleep(SETTLE_POLL);
    }

    let engine_inputs = stream_layout(engine, kAudioObjectPropertyScopeInput)?;
    let engine_outputs = stream_layout(engine, kAudioObjectPropertyScopeOutput)?;
    let selected_inputs = stream_layout(input_id, kAudioObjectPropertyScopeInput)?;
    let selected_outputs = stream_layout(output_id, kAudioObjectPropertyScopeOutput)?;
    let output_start = if input_id == output_id {
        0
    } else {
        let input_outputs = stream_layout(input_id, kAudioObjectPropertyScopeOutput)?;
        let other_inputs = stream_layout(output_id, kAudioObjectPropertyScopeInput)?;
        check_aggregate_layout(&engine_inputs, &selected_inputs, &other_inputs)?;
        check_aggregate_layout(&engine_outputs, &input_outputs, &selected_outputs)?;
        width(&input_outputs)
    };
    let plan = input_channel_plan(
        project_channels,
        width(&selected_outputs),
        width(&selected_inputs),
        inputs,
        output_start,
        config.audio_bus_channels,
    )?;
    let identity = CaptureIdentity {
        engine_name,
        engine_uid,
        engine,
        input: input_id,
        input_uid: input_uid.into(),
        output: output_id,
        output_uid,
        rate,
        input_layout: engine_inputs,
        output_layout: engine_outputs,
    };
    identity.verify()?;
    Ok(Some(CaptureRoute {
        input: SessionAudioInput {
            uid: input.uid,
            name: input.name,
        },
        plan,
        identity,
        aggregate,
    }))
}

pub(crate) fn resolve_input(uid: &str, inputs: u32, rate: u32) -> Result<AudioInputDevice, String> {
    let input = list_input_devices(rate)?
        .into_iter()
        .find(|device| device.uid == uid)
        .ok_or("audio.errors.inputMissing")?;
    if input.max_input_channels < inputs {
        let name = &input.name;
        return Err(format!(
            "audio.errors.inputChannels: {name} · {inputs}ch · {rate} Hz"
        ));
    }
    Ok(input)
}

fn resolve_devices(
    input_uid: &str,
    output: &DeviceCapability,
) -> Result<(u32, u32, String), String> {
    let output_uid = output.uid.clone().ok_or("audio.errors.outputUnavailable")?;
    let input_id = device_object(input_uid).ok_or("audio.errors.inputMissing")?;
    let output_id = device_object(&output_uid).ok_or("audio.errors.outputUnavailable")?;
    Ok((input_id, output_id, output_uid))
}

pub(crate) fn input_channel_plan(
    project_channels: u32,
    output_channels: u32,
    input_channels: u32,
    requested_inputs: u32,
    output_start: u32,
    bus_capacity: u32,
) -> Result<ChannelPlan, String> {
    if requested_inputs > input_channels {
        return Err(format!(
            "audio.errors.inputChannels: {input_channels}ch / {requested_inputs}ch"
        ));
    }
    if output_channels == 0 {
        return Err("audio.errors.outputUnavailable".into());
    }
    let mut plan = channel_plan(project_channels, output_channels);
    plan.input_channels = requested_inputs;
    plan.hardware_output_start = output_start;
    let required = output_start
        .checked_add(plan.bridged_channels)
        .and_then(|span| span.checked_add(requested_inputs))
        .and_then(|start| start.checked_add(project_channels))
        .filter(|&total| total <= i32::MAX as u32)
        .ok_or("audio.errors.busLimit")?;
    if bus_capacity < required {
        return Err(format!(
            "audio.errors.busCapacity: audio.scsynth.audioBusChannels {bus_capacity} → {required}"
        ));
    }
    plan.private_bus_start = required - project_channels;
    Ok(plan)
}

fn width(layout: &[(u32, u32)]) -> u32 {
    // stream_layout has already checked consecutive, representable channel bounds.
    layout.last().map_or(0, |&(start, count)| start - 1 + count)
}

fn check_aggregate_layout(
    aggregate: &[(u32, u32)],
    first: &[(u32, u32)],
    second: &[(u32, u32)],
) -> Result<(), String> {
    let offset = width(first);
    let expected = first.iter().copied().chain(
        second
            .iter()
            .map(|&(start, count)| (start.saturating_add(offset), count)),
    );
    if aggregate.iter().copied().eq(expected) {
        Ok(())
    } else {
        Err("audio.errors.channelLayout".into())
    }
}

#[link(name = "AVFoundation", kind = "framework")]
extern "C" {
    static AVMediaTypeAudio: *const NSString;
}

fn microphone_access(cancelled: impl Fn() -> bool) -> Result<bool, String> {
    objc2::rc::autoreleasepool(|_| {
        // AVMediaTypeAudio is an immutable AVFoundation NSString constant.
        let media_type = unsafe { &*AVMediaTypeAudio };
        let device = objc2::class!(AVCaptureDevice);
        // AVAuthorizationStatus is NSInteger on the supported macOS architectures.
        let status: isize =
            unsafe { objc2::msg_send![device, authorizationStatusForMediaType: media_type] };
        let denied = || "audio.errors.microphonePermission".to_string();
        match status {
            3 => Ok(true), // authorized
            0 => {
                // not determined
                if cancelled() {
                    return Ok(false);
                }
                let (sender, receiver) = mpsc::channel();
                let completion = RcBlock::new(move |allowed: Bool| {
                    let _ = sender.send(allowed.as_bool());
                });
                // AVFoundation copies the completion block for its asynchronous response.
                unsafe {
                    let _: () = objc2::msg_send![
                        device,
                        requestAccessForMediaType: media_type,
                        completionHandler: &*completion
                    ];
                }
                while !cancelled() {
                    match receiver.recv_timeout(Duration::from_millis(100)) {
                        Ok(true) => return Ok(true),
                        Ok(false) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                            return Err(denied())
                        }
                        Err(mpsc::RecvTimeoutError::Timeout) => {}
                    }
                }
                Ok(false)
            }
            _ => Err(denied()),
        }
    })
}

fn address(selector: u32, scope: u32) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress {
        mSelector: selector,
        mScope: scope,
        mElement: kAudioObjectPropertyElementMain,
    }
}

fn scalar<T: Copy>(id: u32, selector: u32) -> Option<T> {
    let mut size = size_of::<T>() as u32;
    let mut value = MaybeUninit::<T>::uninit();
    // The requested selectors have a fixed scalar representation. Check the returned width
    // before reading the value initialized by the HAL.
    let status = unsafe {
        AudioObjectGetPropertyData(
            id,
            NonNull::from(&mut address(selector, kAudioObjectPropertyScopeGlobal)),
            0,
            std::ptr::null(),
            NonNull::from(&mut size),
            NonNull::from(&mut value).cast(),
        )
    };
    (status == 0 && size as usize == size_of::<T>()).then(|| unsafe { value.assume_init() })
}

fn hal_string(id: u32, selector: u32) -> Option<String> {
    // CoreAudio transfers ownership for the string selectors used here.
    let value = NonNull::new(scalar::<*mut CFString>(id, selector)?)?;
    Some(unsafe { CFRetained::from_raw(value) }.to_string())
}

fn object_list(id: u32, selector: u32, scope: u32) -> Option<Vec<u32>> {
    let mut property = address(selector, scope);
    let mut size = 0u32;
    // Both list properties return a packed array of AudioObjectIDs.
    let status = unsafe {
        AudioObjectGetPropertyDataSize(
            id,
            NonNull::from(&mut property),
            0,
            std::ptr::null(),
            NonNull::from(&mut size),
        )
    };
    if status != 0 || size % 4 != 0 {
        return None;
    }
    if size == 0 {
        return Some(Vec::new());
    }
    let mut objects = vec![0u32; size as usize / 4];
    let capacity = size;
    let status = unsafe {
        AudioObjectGetPropertyData(
            id,
            NonNull::from(&mut property),
            0,
            std::ptr::null(),
            NonNull::from(&mut size),
            NonNull::new(objects.as_mut_ptr())?.cast(),
        )
    };
    if status != 0 || size > capacity || size % 4 != 0 {
        return None;
    }
    objects.truncate(size as usize / 4);
    Some(objects)
}

fn active_pair(engine: u32, input: u32, output: u32) -> bool {
    object_list(
        engine,
        kAudioAggregateDevicePropertyActiveSubDeviceList,
        kAudioObjectPropertyScopeGlobal,
    )
    .is_some_and(|members| {
        members.len() == 2 && members.contains(&input) && members.contains(&output)
    })
}

fn ordered_members(engine: u32, input_uid: &str, output_uid: &str) -> bool {
    scalar::<*mut CFArray<CFString>>(engine, kAudioAggregateDevicePropertyFullSubDeviceList)
        .and_then(NonNull::new)
        // The HAL returns an owned array of CFStrings for this property.
        .map(|members| unsafe { CFRetained::from_raw(members) })
        .is_some_and(|members| {
            members
                .iter()
                .map(|uid| uid.to_string())
                .eq([input_uid, output_uid])
        })
}

fn stream_layout(device: u32, scope: u32) -> Result<Vec<(u32, u32)>, String> {
    let error = || "audio.errors.channelLayout".to_string();
    let streams = object_list(device, kAudioDevicePropertyStreams, scope).ok_or_else(error)?;
    let mut layout = Vec::new();
    for stream in streams {
        let start = scalar::<u32>(stream, kAudioStreamPropertyStartingChannel).ok_or_else(error)?;
        let format =
            scalar::<AudioStreamBasicDescription>(stream, kAudioStreamPropertyVirtualFormat)
                .ok_or_else(error)?;
        layout.push((start, format.mChannelsPerFrame));
    }
    layout.sort_unstable();
    let mut next = 1u32;
    for &(start, count) in &layout {
        if start != next || count == 0 {
            return Err(error());
        }
        next = next.checked_add(count).ok_or_else(error)?;
    }
    Ok(layout)
}

fn set_rate(engine: u32, rate: u32) -> Result<(), String> {
    let rate_hz = f64::from(rate);
    if scalar::<f64>(engine, kAudioDevicePropertyNominalSampleRate) == Some(rate_hz) {
        return Ok(());
    }
    let mut property = address(
        kAudioDevicePropertyNominalSampleRate,
        kAudioObjectPropertyScopeGlobal,
    );
    // The HAL reads one Float64 from rate_hz synchronously.
    let status = unsafe {
        AudioObjectSetPropertyData(
            engine,
            NonNull::from(&mut property),
            0,
            std::ptr::null(),
            size_of::<f64>() as u32,
            NonNull::from(&rate_hz).cast(),
        )
    };
    if status != 0 {
        return Err(format!(
            "audio.errors.sampleRate: {rate} Hz (OSStatus {status})"
        ));
    }
    Ok(())
}

fn dictionary(keys: &[&CStr], values: &[&CFType]) -> CFRetained<CFDictionary<CFString, CFType>> {
    let strings: Vec<_> = keys
        .iter()
        .map(|key| CFString::from_str(key.to_str().unwrap()))
        .collect();
    let keys: Vec<_> = strings.iter().map(|key| &**key).collect();
    CFDictionary::from_slices(&keys, values)
}

fn create_aggregate(uid: &str, name: &str, input: &str, output: &str) -> Result<(), String> {
    let input = CFString::from_str(input);
    let output = CFString::from_str(output);
    let uid = CFString::from_str(uid);
    let name = CFString::from_str(name);
    let yes = CFNumber::new_i32(1);
    let no = CFNumber::new_i32(0);
    let members = [(&*input, &*yes), (&*output, &*no)].map(|(uid, drift)| {
        dictionary(
            &[kAudioSubDeviceUIDKey, kAudioSubDeviceDriftCompensationKey],
            &[uid.as_ref(), drift.as_ref()],
        )
    });
    let members = CFArray::from_objects(&[&*members[0], &*members[1]]);
    let config = dictionary(
        &[
            kAudioAggregateDeviceUIDKey,
            kAudioAggregateDeviceNameKey,
            kAudioAggregateDeviceSubDeviceListKey,
            kAudioAggregateDeviceMainSubDeviceKey,
            kAudioAggregateDeviceIsPrivateKey,
        ],
        &[
            uid.as_ref(),
            name.as_ref(),
            members.as_ref(),
            output.as_ref(),
            no.as_ref(),
        ],
    );
    let mut id = kAudioObjectUnknown;
    // Each key has the CF type documented for CoreAudio's aggregate description.
    let status =
        unsafe { AudioHardwareCreateAggregateDevice(config.as_opaque(), NonNull::from(&mut id)) };
    if status != 0 || id == kAudioObjectUnknown {
        Err(format!("audio.errors.aggregate: OSStatus {status}"))
    } else {
        Ok(())
    }
}

pub(crate) fn is_managed_uid(uid: &str) -> bool {
    uid.strip_prefix(UID_PREFIX).is_some_and(|suffix| {
        suffix.len() == 32
            && suffix
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    })
}

fn aggregate_name(uid: &str) -> String {
    format!("PNDS Audio {}", &uid[UID_PREFIX.len()..])
}

pub(crate) fn is_managed_marker(marker: &str) -> bool {
    marker
        .strip_prefix("PNDS Audio ")
        .is_some_and(|id| is_managed_uid(&format!("{UID_PREFIX}{id}")))
}

struct OwnedAggregate {
    uid: String,
    receipt: PathBuf,
    _lock: File,
    registry: ChildRegistry,
    created: bool,
}

fn lock_receipt(file: &File) -> std::io::Result<()> {
    // The file stays open for the lease's lifetime. The same lock fences recovery.
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

impl OwnedAggregate {
    fn reserve(app_data_dir: &Path) -> Result<Self, String> {
        let mut random = [0u8; 16];
        SystemRandom::new()
            .fill(&mut random)
            .map_err(|_| "Could not generate an audio device UID")?;
        let token: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
        let uid = format!("{UID_PREFIX}{token}");
        let dir = app_data_dir.join(RECORD_DIR);
        let reserve = || -> std::io::Result<_> {
            fs::create_dir_all(&dir)?;
            let temp = tempfile::NamedTempFile::new_in(&dir)?;
            lock_receipt(temp.as_file())?;
            let receipt = dir.join(&uid);
            let file = temp.persist_noclobber(&receipt)?;
            Ok((receipt, file))
        };
        let (receipt, file) = reserve().map_err(|error| {
            format!("Could not record the audio aggregate's ownership: {error}")
        })?;
        Ok(Self {
            uid,
            receipt,
            _lock: file,
            registry: ChildRegistry::new(app_data_dir.to_path_buf()),
            created: false,
        })
    }

    fn name(&self) -> String {
        aggregate_name(&self.uid)
    }

    fn retire(&self) -> Result<(), String> {
        if self.registry.has_record(&self.name())? {
            return Err("The aggregate still has a supervised scsynth process record".into());
        }
        let deadline = Instant::now() + SETTLE_TIMEOUT;
        let device = loop {
            let device = device_object_checked(&self.uid)?;
            if device.is_some() || !self.created {
                break device;
            }
            // CoreAudio can still be publishing after a cancelled startup.
            if Instant::now() >= deadline {
                return Err("CoreAudio has not published the aggregate for cleanup".into());
            }
            thread::sleep(SETTLE_POLL);
        };
        if let Some(device) = device {
            if scalar::<u32>(device, kAudioObjectPropertyClass)
                != Some(kAudioAggregateDeviceClassID)
            {
                return Err("The recorded UID does not identify a CoreAudio aggregate".into());
            }
            if !hal_string(device, kAudioObjectPropertyName).is_some_and(|name| name == self.name())
            {
                return Err("The aggregate no longer has its PNDS ownership name".into());
            }
            let deadline = Instant::now() + SETTLE_TIMEOUT;
            while scalar::<u32>(device, kAudioDevicePropertyDeviceIsRunningSomewhere) != Some(0) {
                if Instant::now() >= deadline {
                    return Err("The aggregate is still in use".into());
                }
                thread::sleep(SETTLE_POLL);
            }
            if device_object_checked(&self.uid)? != Some(device) {
                return Err("The aggregate changed while waiting for cleanup".into());
            }
            let status = unsafe { AudioHardwareDestroyAggregateDevice(device) };
            if status != 0 {
                return Err(format!(
                    "CoreAudio could not destroy the aggregate (OSStatus {status})"
                ));
            }
            let deadline = Instant::now() + SETTLE_TIMEOUT;
            while device_object_checked(&self.uid)?.is_some() {
                if Instant::now() >= deadline {
                    return Err("CoreAudio has not finished removing the aggregate".into());
                }
                thread::sleep(SETTLE_POLL);
            }
        }
        fs::remove_file(&self.receipt)
            .map_err(|error| format!("Could not clear the aggregate record: {error}"))
    }
}

impl Drop for OwnedAggregate {
    fn drop(&mut self) {
        if let Err(error) = self.retire() {
            log::warn!("Retaining audio aggregate record for {}: {error}", self.uid);
        }
    }
}

pub(crate) fn recover_aggregates(app_data_dir: &Path) {
    let Ok(entries) = fs::read_dir(app_data_dir.join(RECORD_DIR)) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(uid) = entry.file_name().into_string() else {
            continue;
        };
        if !is_managed_uid(&uid) || !entry.file_type().is_ok_and(|kind| kind.is_file()) {
            continue;
        }
        let receipt = entry.path();
        if let Ok(file) = File::open(&receipt) {
            if lock_receipt(&file).is_ok() {
                drop(OwnedAggregate {
                    uid,
                    receipt,
                    _lock: file,
                    registry: ChildRegistry::new(app_data_dir.to_path_buf()),
                    created: false,
                });
            }
        }
    }
}

/// A real receipt lease without publishing a CoreAudio device or opening I/O.
#[cfg(test)]
pub(crate) fn receipt_fixture(app_data_dir: &Path) -> (CaptureRoute, PathBuf) {
    let aggregate = OwnedAggregate::reserve(app_data_dir).unwrap();
    let receipt = aggregate.receipt.clone();
    let route = CaptureRoute {
        input: SessionAudioInput {
            uid: "fixture-input".into(),
            name: "Fixture input".into(),
        },
        plan: super::channel_plan(2, 2),
        identity: CaptureIdentity {
            engine_name: aggregate.name(),
            engine_uid: aggregate.uid.clone(),
            engine: 0,
            input: 0,
            input_uid: "fixture-input".into(),
            output: 0,
            output_uid: "fixture-output".into(),
            rate: 48_000,
            input_layout: Vec::new(),
            output_layout: Vec::new(),
        },
        aggregate: Some(aggregate),
    };
    (route, receipt)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn routes_two_channels_to_the_second_device_without_overlapping_the_input() {
        let plan = input_channel_plan(2, 2, 2, 2, 2, 8).unwrap();
        assert_eq!(plan.hardware_output_channels(), 4);
        assert_eq!(plan.input_channels, 2);
        assert_eq!(plan.private_bus_start, 6);
        assert_eq!(super::super::master_instance_spec(&plan, 0).1, 6);
        assert_eq!(super::super::master_instance_spec(&plan, 1).2, 3);
        assert_eq!(
            input_channel_plan(2, 2, 2, 2, 2, 7).unwrap_err(),
            "audio.errors.busCapacity: audio.scsynth.audioBusChannels 7 → 8"
        );
        let config = ScsynthConfig {
            sample_rate: 48_000,
            block_size: 64,
            audio_bus_channels: 8,
        };
        let args = super::super::scsynth_args(
            &config,
            &plan,
            57110,
            Path::new("/plugins"),
            Some("PNDS aggregate"),
        );
        assert_eq!(args[0..4], ["-i", "2", "-o", "4"]);
        assert!(!args.iter().any(|arg| arg == "-S"));
    }

    #[test]
    fn single_input_and_channel_poor_output_keep_the_project_bus_width() {
        let plan = input_channel_plan(8, 2, 1, 1, 0, 16).unwrap();
        assert_eq!(plan.project_channels, 8);
        assert_eq!(plan.private_bus_start, 3);
        assert_eq!(plan.bridged_channels, 2);
        assert!(input_channel_plan(2, 2, 1, 2, 0, 16).is_err());
    }

    #[test]
    fn rejects_reordered_or_mirrored_aggregate_streams() {
        let a = [(1, 2)];
        let b = [(1, 1), (2, 1)];
        assert!(check_aggregate_layout(&[(1, 2), (3, 1), (4, 1)], &a, &b).is_ok());
        assert!(check_aggregate_layout(&[(1, 2)], &a, &b).is_err());
        assert!(check_aggregate_layout(&[(1, 1), (2, 1), (3, 2)], &a, &b).is_err());
    }

    #[test]
    fn recovery_skips_the_locked_receipt_and_never_scans_unrelated_files() {
        let dir = tempfile::tempdir().unwrap();
        let lease = OwnedAggregate::reserve(dir.path()).unwrap();
        let receipt = lease.receipt.clone();
        let unrelated = receipt.with_file_name("other");
        fs::write(&unrelated, "").unwrap();
        recover_aggregates(dir.path());
        assert!(receipt.exists());
        assert!(is_managed_marker(&lease.name()));
        drop(lease);
        recover_aggregates(dir.path());
        assert!(!receipt.exists());
        assert!(unrelated.exists());
    }

    #[test]
    #[ignore = "native acceptance: temporarily publishes an aggregate of the default devices without opening audio I/O"]
    fn creates_and_retires_default_device_aggregate_without_capture() {
        let host = cpal::default_host();
        let input = host.default_input_device().expect("a default input device");
        let output = host
            .default_output_device()
            .expect("a default output device");
        let input_uid = input.id().unwrap();
        let output_uid = output.id().unwrap();
        assert_ne!(
            input_uid, output_uid,
            "select distinct default devices for this test"
        );
        let input_id = device_object(input_uid.id()).unwrap();
        let output_id = device_object(output_uid.id()).unwrap();
        assert_eq!(
            scalar::<f64>(input_id, kAudioDevicePropertyNominalSampleRate),
            scalar::<f64>(output_id, kAudioDevicePropertyNominalSampleRate),
            "select a common nominal sample rate before running this test"
        );
        let dir = tempfile::tempdir().unwrap();
        let mut lease = OwnedAggregate::reserve(dir.path()).unwrap();
        create_aggregate(&lease.uid, &lease.name(), input_uid.id(), output_uid.id()).unwrap();
        lease.created = true;
        let deadline = Instant::now() + SETTLE_TIMEOUT;
        let engine = loop {
            if let Some(engine) = device_object(&lease.uid) {
                if active_pair(engine, input_id, output_id) {
                    break engine;
                }
            }
            assert!(
                Instant::now() < deadline,
                "aggregate membership did not resolve"
            );
            thread::sleep(SETTLE_POLL);
        };
        assert!(ordered_members(engine, input_uid.id(), output_uid.id()));
        assert_eq!(
            hal_string(engine, kAudioAggregateDevicePropertyMainSubDevice).as_deref(),
            Some(output_uid.id())
        );
        for scope in [
            kAudioObjectPropertyScopeInput,
            kAudioObjectPropertyScopeOutput,
        ] {
            let aggregate = stream_layout(engine, scope).unwrap();
            let first = stream_layout(input_id, scope).unwrap();
            let second = stream_layout(output_id, scope).unwrap();
            check_aggregate_layout(&aggregate, &first, &second).unwrap();
        }
        let uid = lease.uid.clone();
        let receipt = lease.receipt.clone();
        drop(lease);
        assert_eq!(device_object_checked(&uid).unwrap(), None);
        assert!(!receipt.exists());
    }
}
