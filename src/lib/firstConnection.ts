import { ipc } from "./ipc";
import { openConnectionTerminal } from "./openConnection";
import type { Connection } from "./types";

/**
 * "Make a key for me": the first connection to a host that only takes a
 * password, turned into the last one that asks for it.
 *
 * The key is made locally by ssh-keygen (ssh_generate_key), saved as the
 * host's key file, and the host opened. That first session tries the new key,
 * is refused, and falls back to the password prompt in the terminal, which the
 * user answers as with plain ssh. Once their shell's prompt is up, the
 * command below is typed (run_once: the startup engine never types into the
 * password prompt itself) and appends the public half to authorized_keys.
 * From then on ssh logs in with the key.
 */

/** What an ed25519 public key line from ssh-keygen looks like, and all it may
 *  contain: it is placed between single quotes in a remote shell command. */
const PUBLIC_KEY = /^ssh-ed25519 [A-Za-z0-9+/=]+ [A-Za-z0-9@._-]+$/;

/** The remote command that adds the key once, with the permissions sshd
 *  insists on (umask 077: the folder 700, the file 600). One line, so it is
 *  typed as one command. */
export function installKeyCommand(publicKey: string) {
  if (!PUBLIC_KEY.test(publicKey)) {
    throw new Error("The new key does not look like an ed25519 public key; it was not sent.");
  }
  const key = `'${publicKey}'`;
  return (
    "umask 077; mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys && " +
    `(grep -qxF ${key} ~/.ssh/authorized_keys || echo ${key} >> ~/.ssh/authorized_keys) && ` +
    'echo "Kelyfos: key added. This host will not ask for a password again."'
  );
}

/**
 * Make the key, save the host with it, and open the first session that
 * installs it. `save` is the store's, so the sidebar updates as usual.
 */
export async function connectWithNewKey(
  host: Connection,
  save: (c: Connection) => Promise<Connection>
) {
  const key = await ipc.sshGenerateKey(host.host);
  const command = installKeyCommand(key.publicKey);
  const saved = await save({ ...host, authMethod: "key", keyPath: key.privatePath });
  await openConnectionTerminal(saved, { title: `${saved.name} · adding key`, runOnce: command });
  return saved;
}
