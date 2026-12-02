# Writing a Kelyfos mod

A mod is a folder in the mods folder. Settings → Mods → **Open mods folder** opens it; it is
`%APPDATA%\kelyfos\mods` on Windows and `~/Library/Application Support/kelyfos/mods` on macOS. A mod
can carry a stylesheet, a script, or both. After you add or change one, press **Reload mods**.

## mod.json

```json
{
  "name": "Agent alerts",
  "version": "1.0.0",
  "description": "Says so when an agent needs you.",
  "main": "main.js",
  "style": "style.css",
  "permissions": ["agents:read"]
}
```

- `name` is what Settings and the palette show. The folder's name is the mod's id.
- `main` and `style` are files inside the mod's folder. A path that leaves the folder is refused.
  Each file can be up to 1 MB.
- `permissions` lists what the script may do. A mod that asks for a permission Kelyfos does not have
  cannot be turned on.

| Permission | What it allows |
| --- | --- |
| `agents:read` | `kelyfos.agents.list()` and the `agent:state` event |
| `agents:message` | `kelyfos.agents.message()`, delivered through the same queue as the Agents list: typed only when an agent is idle |
| `spaces:read` | `kelyfos.spaces.list()` and the `space:open` event |

Nothing here reaches the terminals directly, the hosts, or the files on disk.

## Where a mod runs

The stylesheet goes into the page as-is.

The script runs in a **Web Worker**, a separate thread with no access to the page or to the
app's internals. Before your code runs, the worker loses:

- `fetch`, `XMLHttpRequest`, `WebSocket` and the other ways to reach the network,
- `importScripts` and `Worker`, so it cannot load more code.

All the script can use is the `kelyfos` object.

Turning a mod on shows its permissions first. If a later version asks for more, the mod stays off
until it is turned on again and the new permissions are reviewed.

## The kelyfos object

Every call returns a promise.

```js
kelyfos.notify(text)                        // a notification, bottom right
kelyfos.commands.register(id, title, run)   // an entry in Ctrl+P, under "Mods"
kelyfos.on(eventName, handler)              // see the events below
kelyfos.agents.list()                       // agents:read
kelyfos.agents.message(terminalIds, text)   // agents:message
kelyfos.spaces.list()                       // spaces:read
```

**Events:**

- `agent:state` gives `{ terminalId, phase }` whenever an agent's phase changes. The phase is `"idle"`, `"running"` or `"waiting"`.
- `space:open` gives `{ id, name }` whenever a space comes to the front.

**Limits:** notifications and messages are capped at 20 a minute per mod. A message an agent gets from a mod
starts with `[From the "<mod name>" mod]`, so the agent knows it did not come from you.

## Example: agent alerts

`main.js`:

```js
const names = new Map();

async function refresh() {
  for (const a of await kelyfos.agents.list()) names.set(a.terminalId, a.title);
}

kelyfos.on("agent:state", async ({ terminalId, phase }) => {
  if (phase !== "waiting") return;
  await refresh();
  kelyfos.notify(`${names.get(terminalId) ?? "An agent"} is waiting for you`);
});

kelyfos.commands.register("count", "How many agents are working?", async () => {
  const agents = await kelyfos.agents.list();
  const working = agents.filter((a) => a.group === "working").length;
  kelyfos.notify(`${working} of ${agents.length} agents are working`);
});
```

Errors your script throws appear under the mod in Settings → Mods.
