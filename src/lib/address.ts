/**
 * Splits what people paste as "the server" into the host form's fields. The
 * forms in the wild are the ones ssh itself and the tools around it print:
 *
 *   web-01.acme.io
 *   deploy@web-01.acme.io:2222
 *   ssh://deploy@web-01.acme.io:2222
 *   ssh -p 2222 deploy@web-01.acme.io
 *   deploy@[fe80::1]:2222
 *
 * Only the fields that were actually present come back: a pasted bare host must
 * not wipe a username or port already typed. Anything this does not recognise
 * is returned whole as the host, and the backend's validation says what is
 * wrong with it, rather than this guessing.
 */
export interface ParsedAddress {
  host: string;
  username?: string;
  port?: number;
}

export function parseAddress(raw: string): ParsedAddress {
  const whole = raw.trim();
  let rest = whole;
  let port: number | undefined;

  if (/^ssh\s/i.test(rest)) {
    rest = rest
      .slice(3)
      .replace(/(^|\s)-p\s*(\d{1,5})(?=\s|$)/, (_, lead: string, p: string) => {
        port = Number(p);
        return lead;
      })
      .trim();
    // Any other option (-i, -J, -o …) is beyond a host field. Hand the whole
    // line back so the user sees it was not taken apart silently.
    if (/\s/.test(rest)) return { host: whole };
  }
  rest = rest.replace(/^ssh:\/\//i, "").replace(/\/+$/, "");

  let username: string | undefined;
  // Last @, since a username may contain one (alex@corp@host).
  const at = rest.lastIndexOf("@");
  if (at > 0) {
    username = rest.slice(0, at);
    rest = rest.slice(at + 1);
  }

  // [v6]:port is the only way to give an IPv6 address a port. A bare address
  // with several colons is IPv6 and keeps them all.
  const bracketed = rest.match(/^\[([^\]]+)\](?::(\d{1,5}))?$/);
  if (bracketed) {
    rest = bracketed[1];
    if (bracketed[2]) port = Number(bracketed[2]);
  } else {
    const hostPort = rest.match(/^([^:]+):(\d{1,5})$/);
    if (hostPort) {
      rest = hostPort[1];
      port = Number(hostPort[2]);
    }
  }

  const parsed: ParsedAddress = { host: rest };
  if (username) parsed.username = username;
  if (port !== undefined && port >= 1 && port <= 65535) parsed.port = port;
  return parsed;
}
