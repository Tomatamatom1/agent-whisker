use agent_whisker_core::Converter;
use anyhow::{Context, Result, bail, ensure};
use std::{
    env,
    fs::File,
    io::{Read, Seek, Write},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

pub struct Local {
    pub ocr: bool,
}

impl Converter for Local {
    fn accepts(&self, extension: &str) -> bool {
        matches!(
            extension,
            "pdf" | "docx" | "xlsx" | "pptx" | "epub" | "odt" | "html" | "htm"
        ) || self.ocr && matches!(extension, "png" | "jpg" | "jpeg" | "tif" | "tiff" | "webp")
    }

    fn extract(&self, extension: &str, bytes: &[u8]) -> Result<String> {
        let format = if extension == "htm" {
            "html"
        } else {
            extension
        };
        let (tool, args) = match format {
            "pdf" => ("pdftotext", vec!["-enc", "UTF-8", "-eol", "unix", "-", "-"]),
            "docx" | "pptx" | "xlsx" | "epub" | "odt" | "html" => (
                "pandoc",
                vec![
                    "--sandbox",
                    "--from",
                    format,
                    "--to",
                    "gfm",
                    "--wrap",
                    "none",
                ],
            ),
            _ if self.ocr => ("tesseract", vec!["stdin", "stdout", "-l", "eng"]),
            _ => bail!("unsupported format"),
        };
        let mut input = tempfile::tempfile()?;
        input.write_all(bytes)?;
        input.rewind()?;
        let mut output = tempfile::tempfile()?;
        let dir = tempfile::tempdir()?;
        let mut command = Command::new(tool);
        command
            .args(args)
            .current_dir(dir.path())
            .env_clear()
            .stdin(input)
            .stdout(output.try_clone()?)
            .stderr(Stdio::null());
        for key in ["PATH", "SystemRoot", "WINDIR", "LANG", "TESSDATA_PREFIX"] {
            if let Some(v) = env::var_os(key) {
                command.env(key, v);
            }
        }
        for key in ["HOME", "USERPROFILE", "TMPDIR", "TMP", "TEMP"] {
            command.env(key, dir.path());
        }
        let mut child = command
            .spawn()
            .with_context(|| format!("cannot start {tool} for {extension}"))?;
        let start = Instant::now();
        const MAX: u64 = 64 * 1024 * 1024;
        let status = loop {
            if let Some(status) = child.try_wait()? {
                break status;
            }
            if start.elapsed() > Duration::from_secs(60) || size(&output)? > MAX {
                let _ = child.kill();
                let _ = child.wait();
                bail!("{tool} exceeded 60 seconds or 64 MiB");
            }
            thread::sleep(Duration::from_millis(10));
        };
        ensure!(
            status.success(),
            "{tool} could not convert this {extension} file"
        );
        ensure!(size(&output)? <= MAX, "converted document exceeds 64 MiB");
        output.rewind()?;
        let mut text = String::new();
        output.read_to_string(&mut text)?;
        ensure!(!text.trim().is_empty(), "{tool} found no text layer");
        Ok(text)
    }
}
fn size(file: &File) -> Result<u64> {
    Ok(file.metadata()?.len())
}
