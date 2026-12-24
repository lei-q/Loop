#[cfg(test)]
use super::catalog::Script;
pub(crate) use loop_core::sma::ScriptSpec;

pub(crate) fn all() -> Vec<ScriptSpec> {
    loop_core::sma::scripts()
        .map(|s| s.spec().clone())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn all_catalog_scripts_have_specs() {
        let specs = all();
        assert_eq!(specs.len(), loop_core::sma::scripts().count());
        assert!(
            specs
                .iter()
                .any(|s| s.id == Script::Comment.id() && !s.browse)
        );
        assert!(specs.iter().filter(|s| s.browse).count() == 5);
    }
}
