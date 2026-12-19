// Same signature library as the updater, without linking the desktop application.
use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};
use std::{env, fs};

fn decode(text: &str) -> String {
    String::from_utf8(STANDARD.decode(text.trim()).expect("invalid base64")).unwrap()
}

fn main() {
    let mut args = env::args().skip(1);
    let version = format!("version:{}", args.next().expect("version"));
    let path = args.next().expect("package");
    let key = PublicKey::decode(&decode(&env::var("ROCKET_UPDATER_PUBLIC_KEY").unwrap())).unwrap();
    let signature = fs::read_to_string(format!("{path}.sig")).expect("missing signature");
    let signature = Signature::decode(&decode(&signature)).unwrap();
    key.verify(&fs::read(&path).unwrap(), &signature, true)
        .expect("invalid updater signature");
    let comment = signature.trusted_comment();
    let versions: Vec<_> = comment
        .split('\t')
        .filter(|s| s.starts_with("version:"))
        .collect();
    assert_eq!(versions, [version.as_str()], "wrong signed version");
    println!("Verified {path}");
}
