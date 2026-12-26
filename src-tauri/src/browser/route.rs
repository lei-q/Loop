//! Decide once per intent. A recommendation cannot authorize an action. Publish
//! binds its concrete channel to the existing preflight fingerprint and queue.
use super::*;
use loop_core::{Store, runlog::now_ms, view};
use rusqlite::params;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Purpose {
    Overview,
    Analytics,
    Research,
    Interaction,
    Native,
    Publish,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Channel {
    Phone,
    Browser,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Decision {
    pub channel: Option<Channel>,
    pub reason: String,
    pub binding: Option<String>,
    pub phone: Option<String>,
    pub alternatives: bool,
}

#[derive(Default, Debug)]
struct History {
    n: u32,
    ok: u32,
    ms: f64,
    cost: f64,
}
impl History {
    // Shrink small samples toward neutral. Reliability dominates the bounded
    // latency/cost tie-breakers. Human wait time isn't comparable to active time.
    fn penalty(&self) -> f64 {
        if self.n < 3 {
            return 0.0;
        }
        let loss = f64::from(self.n - self.ok + 1) / f64::from(self.n + 2);
        (loss - 0.2) * 100.0
            + (self.ms / 15_000.0).clamp(0.0, 8.0)
            + (self.cost * 10.0).clamp(0.0, 8.0)
    }
    fn load(
        store: &Store,
        user: &str,
        acct: &str,
        binding: &str,
        purpose: Purpose,
        channel: Channel,
    ) -> Result<Self> {
        let query=match (purpose,channel){
            (Purpose::Publish,_) => "SELECT e.status='done',0,0 FROM errand e JOIN message m ON m.id=e.message_id
                LEFT JOIN browser_post p ON p.task=e.id WHERE json_extract(m.refs,'$.publishAccount')=?1
                AND e.status IN ('done','failed') AND e.ended_at>=?3 AND
                ((?2='' AND e.mode<>'browser') OR (e.mode='browser' AND p.binding=?2))
                ORDER BY e.ended_at DESC LIMIT 20",
            (_,Channel::Browser)=>"SELECT s.completed,s.elapsed_ms,s.cost FROM web_step s JOIN web_work w ON w.id=s.work
                WHERE w.account=?1 AND w.binding=?2 AND s.at>=?3 AND w.purpose=?4 AND w.owner=?5
                AND s.completed IS NOT NULL ORDER BY s.at DESC,s.seq DESC LIMIT 20",
            (_,Channel::Phone)=>"SELECT e.status='done',max(0,e.ended_at-e.created_at),e.cost_cny
                FROM errand e JOIN phone_route r ON r.errand=e.id
                WHERE e.account_id=?1 AND ?2='' AND e.ended_at>=?3 AND r.purpose=?4 AND r.owner=?5
                AND e.status IN ('done','failed') ORDER BY e.ended_at DESC LIMIT 20",
        };
        let id = if channel == Channel::Browser {
            binding
        } else {
            ""
        };
        let since = now_ms() - 30 * 86_400_000;
        let name = serde_json::to_value(purpose)?;
        let c = store.conn();
        let sql = format!(
            "SELECT count(*),coalesce(sum(ok),0),coalesce(avg(ms),0.0),coalesce(avg(cost),0.0) FROM (WITH samples(ok,ms,cost) AS ({query}) SELECT * FROM samples)"
        );
        let mut stmt = c.prepare(&sql)?;
        let values = params![acct, id, since, name.as_str(), user];
        let n = stmt.parameter_count();
        Ok(stmt.query_row(&values[..n], |r| {
            Ok(Self {
                n: r.get(0)?,
                ok: r.get(1)?,
                ms: r.get(2)?,
                cost: r.get(3)?,
            })
        })?)
    }
}

struct Options {
    phone: Result<String, String>,
    web: Result<String, String>,
    phone_history: History,
    web_history: History,
}
impl Options {
    fn pick(mut self, purpose: Purpose, requested: Option<Channel>) -> Decision {
        use Channel::*;
        use Purpose::*;
        if matches!(purpose, Interaction | Native) {
            self.web = Err("需要手机应用内操作".into())
        }
        if matches!(purpose, Research) {
            self.phone = Err("网页研究需使用浏览器".into())
        }
        let both = self.phone.is_ok() && self.web.is_ok();
        let (channel, reason) = match (requested, &self.phone, &self.web) {
            (Some(Phone), Err(e), _) | (Some(Browser), _, Err(e)) => (None, e.clone()),
            (Some(c), _, _) => (Some(c), "按你指定的方式执行".into()),
            (_, Err(p), Err(w)) => (None, format!("{p}。{w}")),
            (_, Ok(_), Err(w)) => (Some(Phone), w.clone()),
            (_, Err(p), Ok(_)) => (Some(Browser), p.clone()),
            _ => {
                let (prefer, why) = match purpose {
                    Publish => (Phone, "手机可直接进入发布流程，网页需本人提交"),
                    Analytics => (Browser, "创作者后台可按作品和周期查看"),
                    _ => (Browser, "后台可直接读取，无需占用手机"),
                };
                let gap = self.web_history.penalty() - self.phone_history.penalty();
                let margin = if purpose == Analytics { 30.0 } else { 15.0 };
                if gap > margin && prefer == Browser || gap < -margin && prefer == Phone {
                    let (pick, h) = if gap > 0.0 {
                        (Phone, &self.web_history)
                    } else {
                        (Browser, &self.phone_history)
                    };
                    (
                        Some(pick),
                        format!(
                            "另一端近期完成 {}/{} 次，综合成功率、耗时和费用调整",
                            h.ok, h.n
                        ),
                    )
                } else {
                    (Some(prefer), why.into())
                }
            }
        };
        Decision {
            channel,
            reason,
            binding: self.web.ok(),
            phone: self.phone.ok(),
            alternatives: both,
        }
    }
}

pub fn decide(
    state: &AppState,
    user: &str,
    account: Option<&view::AccountView>,
    binding: Option<&db::Binding>,
    purpose: Purpose,
    requested: Option<Channel>,
) -> Result<Decision> {
    ensure!(owner(state) == user, "当前用户已变化");
    if let Some(a) = account {
        ensure!(
            !matches!(a.status.as_str(), "bad" | "paused"),
            "账号已暂停或不可用，请先核对账号"
        );
        if let Some(b) = binding {
            ensure!(
                b.account_id == a.id
                    && b.platform == a.platform
                    && b.handle == a.handle
                    && !b.standalone,
                "账号绑定已改变"
            );
        }
    } else {
        ensure!(binding.is_some_and(|b| b.standalone), "请先选择有效账号");
    }
    let store = &state.engine.store;
    let phone = account
        .ok_or_else(|| "账号仅绑定了浏览器".to_owned())
        .and_then(|a| {
            crate::phone_tools::check_phone_in(store, &state.engine.orch, &a.phone_id)
                .map(|_| a.phone_id.clone())
                .map_err(|_| "手机离线、忙碌或正在接管".to_owned())
        });
    let web = binding
        .ok_or_else(|| "未关联浏览器".to_owned())
        .and_then(|b| {
            if !b.valid || !db::matches_account(store, b).unwrap_or(false) {
                return Err("浏览器绑定已变化".into());
            }
            if runtime::executable().is_none() {
                return Err("未安装支持的浏览器".into());
            }
            if lookup(&b.platform).is_ok_and(|site| site.global)
                && network(state, user, true).is_err()
            {
                return Err("海外环境未就绪".into());
            }
            if b.health != "online" {
                return Err(match b.health.as_str() {
                    "expired" => "网页登录已过期",
                    "network" => "网页连接失败",
                    _ => "网页身份待核对",
                }
                .into());
            }
            Ok(b.id.clone())
        });
    if requested.is_none()
        && binding.is_some_and(|b| matches!(b.health.as_str(), "mismatch" | "unknown"))
    {
        bail!("网页身份需要核对，请检查账号或明确指定手机");
    }
    let (phone_history, web_history) = if let (Ok(_), Ok(id), Some(a)) = (&phone, &web, account) {
        (
            History::load(store, user, &a.id, id, purpose, Channel::Phone)?,
            History::load(store, user, &a.id, id, purpose, Channel::Browser)?,
        )
    } else {
        Default::default()
    };
    Ok(Options {
        phone,
        web,
        phone_history,
        web_history,
    }
    .pick(purpose, requested))
}

pub fn for_publish(
    state: &AppState,
    user: &str,
    bindings: &[db::Binding],
) -> Result<BTreeMap<String, Decision>> {
    let mut decisions = BTreeMap::new();
    if !bindings.iter().any(|b| b.valid && !b.standalone) {
        return Ok(decisions);
    }
    for a in view::accounts(&state.engine.store)? {
        if let Some(b) = bindings
            .iter()
            .find(|b| b.valid && !b.standalone && b.account_id == a.id)
        {
            let d = decide(state, user, Some(&a), Some(b), Purpose::Publish, None).unwrap_or_else(
                |e| Decision {
                    channel: None,
                    reason: e.to_string(),
                    phone: None,
                    binding: None,
                    alternatives: false,
                },
            );
            decisions.insert(a.id, d);
        }
    }
    Ok(decisions)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn both() -> Options {
        Options {
            phone: Ok("P".into()),
            web: Ok("B".into()),
            phone_history: History::default(),
            web_history: History::default(),
        }
    }
    #[test]
    fn route_respects_intent_and_pins() {
        use Channel::*;
        use Purpose::*;
        for (purpose, c) in [
            (Overview, Browser),
            (Analytics, Browser),
            (Publish, Phone),
            (Native, Phone),
            (Interaction, Phone),
            (Research, Browser),
        ] {
            assert_eq!(both().pick(purpose, None).channel, Some(c));
        }
        assert!(both().pick(Interaction, Some(Browser)).channel.is_none());
        assert_eq!(both().pick(Overview, Some(Phone)).channel, Some(Phone));
        let mut o = both();
        o.phone = Err("手机离线".into());
        assert_eq!(o.pick(Publish, None).channel, Some(Browser));
        let mut o = both();
        o.web = Err("登录过期".into());
        assert!(o.pick(Overview, Some(Browser)).channel.is_none());
        let mut o = both();
        o.web_history = History {
            n: 10,
            ok: 1,
            ..Default::default()
        };
        assert_eq!(o.pick(Overview, None).channel, Some(Phone));
    }
    #[test]
    fn comparable_samples_only() -> Result<()> {
        let s = Store::memory()?;
        for p in [Purpose::Overview, Purpose::Publish] {
            for c in [Channel::Phone, Channel::Browser] {
                assert_eq!(History::load(&s, "user", "a", "b", p, c)?.n, 0);
            }
        }
        Ok(())
    }
}
