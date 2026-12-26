// Mobile webviews can hash bounded chunks via WebCrypto without loading a video in memory.
// Hash the ordered list of fixed-size block hashes, including the last short block.
pub fn manifest(path: &std::path::Path) -> anyhow::Result<String> {
    use std::{fs, io::Read};
    const CHUNK: usize = 262144;
    const MAX: u64 = 8 * 1024 * 1024 * 1024;
    use sha2::{Digest, Sha256};
    let mut f = fs::File::open(path)?;
    let mut total = f.metadata()?.len();
    anyhow::ensure!(total <= MAX, "文件超过 8 GB");
    let mut buf = vec![0; CHUNK];
    let mut hash = Sha256::new();
    while total > 0 {
        let n = CHUNK.min(total as usize);
        f.read_exact(&mut buf[..n])?;
        hash.update(Sha256::digest(&buf[..n]));
        total -= n as u64;
    }
    Ok(format!("{:x}", hash.finalize()))
}

#[cfg(test)]
mod tests {
    #[test]
    fn fixed_manifest_matches_webcrypto_with_short_final_block() -> anyhow::Result<()> {
        let file = std::env::temp_dir().join(format!("loop-manifest-{:x}", rand::random::<u128>()));
        std::fs::write(&file, vec![b'x'; 650000])?;
        let digest = super::manifest(&file)?;
        std::fs::remove_file(file)?;
        assert_eq!(
            digest,
            "c4ca199dd1ef2cbcab68ef12e0e8ea80bd3ae114d17df6b6639a8b2e0c370b04"
        );
        Ok(())
    }
}
