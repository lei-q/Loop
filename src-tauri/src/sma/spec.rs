use super::catalog::Script;
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScriptSpec {
    pub id: String,
    pub title: String,
    pub app: String,
    pub platform: String,
    pub intent: String,
    pub needs: Vec<String>,
    pub gates: Vec<String>,
    pub browse: bool,
}

pub(crate) fn all() -> Vec<ScriptSpec> {
    super::catalog::SCRIPTS
        .into_iter()
        .map(|script| {
            let route = script.route();
            ScriptSpec {
                id: script.id().into(),
                title: route.title.clone(),
                app: route.app.clone(),
                platform: route.platform.clone(),
                intent: route.intent.clone(),
                needs: route.must_have.clone(),
                gates: route.gates.clone(),
                browse: script.is_browse(),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn all_catalog_scripts_have_specs() {
        let specs = all();
        assert_eq!(specs.len(), super::super::catalog::SCRIPTS.len());
        assert!(
            specs
                .iter()
                .any(|s| s.id == Script::Comment.id() && !s.browse)
        );
        assert!(specs.iter().filter(|s| s.browse).count() == 5);
    }
}
