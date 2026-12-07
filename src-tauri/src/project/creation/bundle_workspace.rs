//! A direct bundle open owns a private, validated copy for the workspace's lifetime.
use super::*;

pub(crate) const BUNDLE_PREVIEWS_DIR: &str = "bundle-previews";

impl CreationAccess {
    pub(crate) fn prepare_path(
        &mut self,
        path: &Path,
        previews: &Path,
        protection: &Protection,
    ) -> Result<CreationWorkspace, CreationError> {
        if path
            .extension()
            .is_none_or(|extension| !extension.eq_ignore_ascii_case("pnds"))
            || path.is_dir()
        {
            return self.prepare(path, protection);
        }

        fs::create_dir_all(previews).map_err(io_error)?;
        let snapshot = tempfile::Builder::new()
            .prefix("preview-")
            .tempdir_in(previews)
            .map_err(io_error)?;
        let root = snapshot.path().join("project");
        crate::project::bundle::extract_validated_bundle(path, &root, None)
            .map_err(|detail| CreationError::new(CreationErrorCode::InvalidProject, detail))?;
        let workspace = self.prepare(&root, protection)?;
        let candidate = self.prepared.as_mut().expect("just prepared the bundle");
        debug_assert_eq!(candidate.descriptor.source, CreationSource::Bundle);
        candidate.bundle_snapshot = Some(snapshot);
        Ok(workspace)
    }

    pub(crate) fn is_reading_bundle(&self, target: &Path) -> bool {
        // Target is a canonical managed install path supplied by the caller.
        [&self.project, &self.prepared]
            .into_iter()
            .flatten()
            .any(|project| {
                project.descriptor.source == CreationSource::Bundle && project.root == target
            })
    }
}

impl CreationAccess {
    /// Copy the selected, held bundle to a completely independent development project.
    pub(crate) fn create_from_bundle(
        &mut self,
        identity: &str,
        parent: &Path,
        folder_name: &str,
        git_identity: (&str, &str),
        protection: &Protection,
    ) -> Result<CreationWorkspace, CreationError> {
        let source = self.current(identity, protection)?;
        if source.descriptor.source != CreationSource::Bundle {
            return Err(CreationError::new(
                CreationErrorCode::Permission,
                "Open a .pnds bundle before creating a project from it",
            ));
        }
        let directory = source.directory.try_clone().map_err(io_error)?;
        let root = source.root.clone();
        let source = read_root::RootAccess {
            root: &root,
            directory: &directory,
        };
        self.prepare_generated(
            parent,
            folder_name,
            git_identity,
            protection,
            None,
            |_, target| copy_bundle_contents(&source, Path::new(""), target, 0),
        )
    }
}

fn copy_bundle_contents(
    source: &read_root::RootAccess<'_>,
    relative: &Path,
    target: &Path,
    depth: usize,
) -> Result<(), CreationError> {
    if depth > MAX_DEPTH {
        return Err(CreationError::new(
            CreationErrorCode::TooLarge,
            "Directory depth exceeds 32",
        ));
    }
    let directory = source.file(&relative.to_string_lossy())?;
    for name in directory_names(directory)? {
        // The new root owns its own Git and private workspace records.
        if name.eq_ignore_ascii_case(".git") || crate::creation_data::contains(Path::new(&name)) {
            continue;
        }
        let child = relative.join(&name);
        let path = child.to_str().ok_or_else(|| {
            CreationError::new(CreationErrorCode::InvalidUtf8, "File path is not UTF-8")
        })?;
        if fs::symlink_metadata(source.root.join(&child))
            .map_err(io_error)?
            .is_symlink()
        {
            return Err(CreationError::new(CreationErrorCode::PathEscape, path));
        }
        let mut input = source.file(path)?;
        let metadata = input.metadata().map_err(io_error)?;
        let output = target.join(name);
        if metadata.is_dir() {
            fs::create_dir(&output).map_err(io_error)?;
            copy_bundle_contents(source, &child, &output, depth + 1)?;
        } else if metadata.is_file() {
            let mut file = File::options()
                .write(true)
                .create_new(true)
                .mode((metadata.mode() & 0o777) | 0o600)
                .open(output)
                .map_err(io_error)?;
            io::copy(&mut input, &mut file).map_err(io_error)?;
        } else {
            return Err(CreationError::new(CreationErrorCode::InvalidProject, path));
        }
    }
    Ok(())
}
