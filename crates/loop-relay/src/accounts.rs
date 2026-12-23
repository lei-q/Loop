//! Who may use a relay that has no shared token. A computer makes up an account name and a token
//! and presents them when it connects; the first time the relay sees the account it remembers a
//! hash of the token, and from then on only the computer with that token may speak for the account.
//! Phones present the account name only: it is as long and as random as a token, they get it from the
//! QR code on the computer's screen, and all it lets them do is connect: a computer will not talk to
//! a phone it has not paired with, and nobody else can pose as the computer.

use loop_protocol::Role;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::PathBuf;

/// Accounts one relay keeps. A relay that anyone may register on needs some bound.
pub const MAX_ACCOUNTS: usize = 20_000;
/// A name or token shorter than this is guessable: refused when an account is made.
pub const MIN_ACCOUNT_LEN: usize = 24;
pub const MIN_TOKEN_LEN: usize = 32;

fn digest(token: &str) -> String {
    Sha256::digest(token.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub struct Accounts {
    /// account name -> hex SHA-256 of the computer's token
    hosts: HashMap<String, String>,
    /// Kept here across restarts, when given.
    path: Option<PathBuf>,
}

impl Accounts {
    pub fn load(path: Option<PathBuf>) -> Accounts {
        let hosts = match path.as_ref().map(std::fs::read) {
            Some(Ok(bytes)) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
                log::warn!("accounts file is not readable ({e}): starting with none; computers register again when they connect");
                HashMap::new()
            }),
            _ => HashMap::new(),
        };
        Accounts { hosts, path }
    }

    /// May this peer join `account`? A computer with an unknown account makes it.
    pub fn authorize(
        &mut self,
        role: Role,
        account: &str,
        token: &str,
    ) -> Result<(), &'static str> {
        match (role, self.hosts.get(account)) {
            (Role::Host, Some(known)) if *known == digest(token) => Ok(()),
            (Role::Host, Some(_)) => Err("bad token"),
            (Role::Device, Some(_)) => Ok(()),
            (Role::Device, None) => Err("unknown account"),
            (Role::Host, None) => {
                if account.len() < MIN_ACCOUNT_LEN {
                    return Err("account name too short");
                }
                if token.len() < MIN_TOKEN_LEN {
                    return Err("token too short");
                }
                if self.hosts.len() >= MAX_ACCOUNTS {
                    return Err("relay is full");
                }
                self.hosts.insert(String::from(account), digest(token));
                self.save();
                log::info!("new account registered ({} in all)", self.hosts.len());
                Ok(())
            }
        }
    }

    fn save(&self) {
        let Some(path) = &self.path else { return };
        let tmp = path.with_extension("tmp");
        let written = std::fs::write(&tmp, serde_json::to_vec(&self.hosts).unwrap())
            .and_then(|_| std::fs::rename(&tmp, path));
        if let Err(e) = written {
            log::warn!("cannot save accounts to {}: {e}", path.display());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ACCT: &str = "acct-0123456789abcdef01234567";
    const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef";

    #[test]
    fn the_first_computer_to_show_up_owns_the_account() {
        let mut a = Accounts::load(None);
        assert_eq!(a.authorize(Role::Host, ACCT, TOKEN), Ok(()));
        assert_eq!(
            a.authorize(Role::Host, ACCT, TOKEN),
            Ok(()),
            "it may come back"
        );
        assert_eq!(
            a.authorize(Role::Host, ACCT, "another-token-another-token-another"),
            Err("bad token")
        );
    }

    #[test]
    fn a_phone_needs_an_account_that_exists_and_no_token() {
        let mut a = Accounts::load(None);
        assert_eq!(
            a.authorize(Role::Device, ACCT, ""),
            Err("unknown account"),
            "phones do not make accounts"
        );
        a.authorize(Role::Host, ACCT, TOKEN).unwrap();
        assert_eq!(a.authorize(Role::Device, ACCT, ""), Ok(()));
        assert_eq!(
            a.authorize(Role::Device, "acct-someone-else-0000000000", ""),
            Err("unknown account")
        );
    }

    #[test]
    fn guessable_names_and_tokens_cannot_make_an_account() {
        let mut a = Accounts::load(None);
        assert_eq!(
            a.authorize(Role::Host, "me", TOKEN),
            Err("account name too short")
        );
        assert_eq!(a.authorize(Role::Host, ACCT, "t"), Err("token too short"));
        assert_eq!(
            a.authorize(Role::Device, ACCT, ""),
            Err("unknown account"),
            "refused ones leave nothing behind"
        );
    }

    #[test]
    fn accounts_survive_a_restart_and_hold_only_a_hash_of_the_token() {
        let dir = std::env::temp_dir().join(format!("loop-relay-accounts-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("accounts.json");
        Accounts::load(Some(file.clone()))
            .authorize(Role::Host, ACCT, TOKEN)
            .unwrap();
        assert!(!std::fs::read_to_string(&file).unwrap().contains(TOKEN));
        let mut again = Accounts::load(Some(file.clone()));
        assert_eq!(
            again.authorize(Role::Host, ACCT, "another-token-another-token-another"),
            Err("bad token")
        );
        assert_eq!(again.authorize(Role::Host, ACCT, TOKEN), Ok(()));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
