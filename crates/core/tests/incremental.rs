use agent_whisker_core::{Context, Converter, DocumentOptions, Store, Tool};
use anyhow::Result;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{cell::Cell, fs};

struct Count(Cell<u32>);
impl Converter for Count {
    fn accepts(&self, ext: &str) -> bool {
        ext == "pdf"
    }
    fn extract(&self, _: &str, raw: &[u8]) -> Result<String> {
        self.0.set(self.0.get() + 1);
        Ok(format!("Converted {}", std::str::from_utf8(raw)?))
    }
}

#[test]
fn edits_preserve_the_database_and_only_changed_bytes_need_conversion() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let store = Store::new(root.join("data"))?;
    store.init()?;
    let ctx = Context::new(root.clone(), root.clone());
    let pdf = root.join("source.pdf");
    fs::write(&pdf, "alpha")?;
    let meta = fs::metadata(&pdf)?;
    let original = fs::metadata(store.file())?;
    let counter = Count(Cell::new(0));
    let load = |title: Option<&str>| {
        store.ingest_with(
            std::slice::from_ref(&pdf),
            &DocumentOptions {
                title: title.map(String::from),
                ..Default::default()
            },
            Some(&counter),
        )
    };
    let id = load(Some("Borealis"))?.ids.remove(0);
    let mut reader = store.reader()?;
    let generation = reader.status(&ctx)["generation"].clone();
    let first = reader.call(&ctx, Tool::LibrarySearch, json!({"query":"borealis"}))?;
    let version = first["docs"][&id]["version"].clone();
    assert_eq!(load(None)?.reused, 1);
    reader.refresh()?;
    assert_eq!(generation, reader.status(&ctx)["generation"]);
    fs::write(&pdf, "alpha")?;
    assert_eq!(load(None)?.unchanged, 1);
    let change = load(Some("Meridian"))?;
    assert_eq!((change.updated, change.units, counter.0.get()), (1, 0, 1));
    assert_eq!(
        reader.call(&ctx, Tool::LibrarySearch, json!({"query":"borealis"}))?["hits"],
        json!([])
    );
    assert_eq!(
        reader.call(&ctx, Tool::LibrarySearch, json!({"query":"meridian"}))?["docs"][&id]["version"],
        version
    );
    fs::write(&pdf, "delta")?;
    fs::File::options()
        .write(true)
        .open(&pdf)?
        .set_modified(meta.modified()?)?;
    assert_eq!(load(None)?.indexed, 1);
    assert_eq!(counter.0.get(), 2);
    assert_eq!(
        reader.call(
            &ctx,
            Tool::LibraryRead,
            json!({"doc":id,"version":version,"chunk":0})
        )?["chunks"][0]["text"],
        "Converted alpha"
    );
    assert_eq!(
        reader.call(&ctx, Tool::LibraryRead, json!({"doc":id,"chunk":0}))?["chunks"][0]["text"],
        "Converted delta"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        assert_eq!(original.ino(), fs::metadata(store.file())?.ino());
    }
    assert_eq!(reader.check(&ctx)?["documents"], 1);
    Ok(())
}

#[test]
fn linking_legacy_hashes_needs_matching_id_and_version_and_never_reextracts() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let store = Store::new(root.join("db"))?;
    store.init()?;
    let pdf = root.join("source.pdf");
    fs::write(&pdf, "pdf content")?;
    let file = root.join("transfer");
    let transfer = [
        json!({"type":"whisker","format":1}),
        json!({"type":"document","id":"d_abc","version":"legacy","title":"Old","path":pdf,
            "scope":"user","kind":"paper","time":42,"text":"Original OCR"}),
        json!({"type":"complete","records":1}),
    ];
    fs::write(&file, transfer.map(|x| x.to_string()).join("\n"))?;
    store.import(&file)?;
    let hash = hex::encode(Sha256::digest("pdf content"));
    for (version, n) in [("mismatch", 0), ("legacy", 1), ("legacy", 0)] {
        let rows = [
            json!({"type":"hashes","format":1}),
            json!({"type":"hash","id":"d_abc","version":version,"digest":hash}),
            json!({"type":"complete","records":1}),
        ];
        fs::write(&file, rows.map(|x| x.to_string()).join("\n"))?;
        assert_eq!(store.import_file_hashes(&file)?.linked, n);
    }
    let counter = Count(Cell::new(0));
    let report = store.ingest_with(&[pdf], &DocumentOptions::default(), Some(&counter))?;
    assert_eq!((report.reused, report.units, counter.0.get()), (1, 0, 0));
    let ctx = Context::new(root.clone(), root.clone());
    let v = store.reader()?.call(
        &ctx,
        Tool::LibraryRead,
        json!({"doc":"d_abc","version":"legacy","chunk":0}),
    )?;
    assert_eq!(v["chunks"][0]["text"], "Original OCR");
    Ok(())
}
