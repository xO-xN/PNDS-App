//! The App-side sender for the External master gain OSC v1 contract.

use std::net::{SocketAddr, ToSocketAddrs, UdpSocket};
use std::sync::Arc;

use rosc::{OscMessage, OscType};
use serde::{Deserialize, Serialize};
use specta::Type;

use super::{volume_percent_to_gain, OscClient};

const GAIN_ADDRESS: &str = "/pnds/v1/master/gain";

#[derive(Debug, Clone, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ExternalVolumeSnapshot {
    /// A successful local UDP send only. The remote gain is unknown.
    pub last_sent_percent: Option<f32>,
    /// Most recent positive volume successfully sent in this run.
    pub restore_percent: Option<f32>,
    pub send_failed: bool,
}

/// Connection and send history are owned by a single running session.
#[derive(Default)]
pub(crate) struct ExternalVolume {
    client: Option<Arc<OscClient>>,
    snapshot: ExternalVolumeSnapshot,
}

impl ExternalVolume {
    pub(crate) fn snapshot(&self) -> ExternalVolumeSnapshot {
        self.snapshot.clone()
    }

    pub(crate) fn client(&self) -> Option<Arc<OscClient>> {
        self.client.clone()
    }

    pub(crate) fn connect(target: &str) -> Result<Arc<OscClient>, String> {
        let mut addresses: Vec<_> = target
            .to_socket_addrs()
            .map_err(|error| format!("Failed to resolve OSC target {target}: {error}"))?
            .collect();
        // PNDS's score transports use UDPv4 for hostnames. Keep explicit IPv6 usable.
        addresses.sort_by_key(SocketAddr::is_ipv6);
        let mut error = format!("No UDP address for OSC target {target}");
        for address in addresses {
            match Self::connect_address(address) {
                Ok(client) => return Ok(Arc::new(client)),
                Err(cause) => error = cause,
            }
        }
        Err(error)
    }

    fn connect_address(address: SocketAddr) -> Result<OscClient, String> {
        let bind = if address.is_ipv4() {
            "0.0.0.0:0"
        } else {
            "[::]:0"
        };
        let socket = UdpSocket::bind(bind)
            .map_err(|error| format!("Failed to create external volume socket: {error}"))?;
        let client =
            OscClient::connect_socket(socket, &address.to_string(), || UdpSocket::bind(bind))?;
        client
            .socket
            .set_nonblocking(true)
            .map_err(|error| format!("Failed to configure external volume socket: {error}"))?;
        Ok(client)
    }

    pub(crate) fn set_percent(
        &mut self,
        percent: f32,
        client: Result<Arc<OscClient>, String>,
    ) -> Result<(), String> {
        let result = client.and_then(|client| {
            client.send(OscMessage {
                addr: GAIN_ADDRESS.into(),
                args: vec![OscType::Float(volume_percent_to_gain(percent))],
            })?;
            self.client = Some(client);
            Ok(())
        });
        self.snapshot.send_failed = result.is_err();
        if result.is_ok() {
            self.snapshot.last_sent_percent = Some(percent);
            if percent > 0.0 {
                self.snapshot.restore_percent = Some(percent);
            }
        } else {
            // A later explicit adjustment may recover after a network change.
            self.client = None;
        }
        result
    }
}
