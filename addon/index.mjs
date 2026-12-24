// The helper as an OpenClaw add-on. It runs inside OpenClaw, so nothing here may throw into it.
import path from "node:path";
import QRCode from "qrcode";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { PAIR_LINK } from "@native/shared";
import { createEngine } from "../connector/engine.mjs";
import { CLIENT, SCOPES } from "../connector/gateway.mjs";
import { draftTool } from "./draft.mjs";

const ID = "native-agents";
const MAILBOX = "wss://agents-mailbox.haider-a99.workers.dev"; // where this add-on and the phone meet, unless the owner sets another

export default definePluginEntry({
  id: ID,
  name: "Native phone app",
  description: "Connects OpenClaw to the Native phone app",
  register(api) {
    let engine = null;
    const settings = () => api.pluginConfig ?? {};

    api.registerService({
      id: ID,
      apiVersion: 2,
      async start(context) {
        const log = (...a) => api.logger.info(`${ID}: ${a.join(" ")}`);
        const { relayUrl = MAILBOX, phoneRelayUrl } = settings();
        const port = Number(process.env.OPENCLAW_GATEWAY_PORT) || context.config?.gateway?.port || 18789;
        engine = createEngine({
          url: `ws://127.0.0.1:${port}`, // the same door the separate helper uses, from inside the machine
          dir: path.join(context.stateDir, ID),
          // Keep this old name: OpenClaw may ask for approval again when a device's details change.
          client: { ...CLIENT, displayName: "Agents phone app", platform: process.platform },
          relay: relayUrl, publicRelay: phoneRelayUrl || relayUrl, computer: "OpenClaw", log,
          // A one-time token limited to what the helper needs. Never operator.admin.
          setupToken: async () => {
            const { issueDeviceBootstrapToken } = await import("openclaw/plugin-sdk/device-bootstrap");
            return (await issueDeviceBootstrapToken({ profile: { roles: ["operator"], scopes: SCOPES } })).token;
          },
        });
        engine.connect().catch((e) => log("couldn't connect:", e.message)); // don't hold up OpenClaw's start
      },
      async stop() { const e = engine; engine = null; e?.stop(); },
    });

    api.registerTool?.(draftTool, { name: draftTool.NAME, promptGuidance: draftTool.GUIDE, workspaceAccess: false });

    const methods = {
      status: () => ({ openclaw: engine.current().link.label, detail: engine.link.detail ?? null, mailbox: engine.host.relayUp ? "Connected" : "Not connected", mailboxId: engine.host.room,
        chats: engine.current().jobs.length, phones: engine.host.phones() }),
      // Right after installing, the mailbox may still be a moment away.
      pair: async () => { for (let i = 0; i < 32 && engine && !engine.host.relayUp; i++) await new Promise((r) => setTimeout(r, 250)); if (!engine) throw new Error("The add-on isn't running"); return engine.host.invite(); },
      remove: ({ id }) => { if (!engine.host.phones().some((p) => p.id === id)) throw new Error("No phone with that ID"); engine.host.remove(id); return { removed: true }; },
    };
    for (const [name, run] of Object.entries(methods)) {
      api.registerGatewayMethod(`${ID}.${name}`, async ({ params, respond }) => {
        try { if (!engine) throw new Error("The add-on isn't running"); respond(true, await run(params ?? {})); }
        catch (e) { respond(false, undefined, { code: "UNAVAILABLE", message: e.message }); }
      }, { scope: name === "status" ? "operator.read" : "operator.admin" }); // only the owner may add or remove phones
    }

    api.registerCli(async ({ program }) => {
      const { addGatewayClientOptions, callGatewayFromCli } = await import("openclaw/plugin-sdk/gateway-runtime");
      const top = program.command(ID).description("Pair and manage phones");
      const add = (name, about, show, params = () => ({})) => addGatewayClientOptions(top.command(name).description(about)).option("--json", "Print JSON", false)
        .action(async (...args) => {
          const opts = args.at(-2);
          const op = name.split(" ")[0];
          const out = await callGatewayFromCli(`${ID}.${op}`, opts, params(...args), { progress: false, scopes: [op === "status" ? "operator.read" : "operator.admin"] });
          console.log(opts.json ? JSON.stringify(out) : await show(out));
        });
      add("status", "Show the connection and paired phones", (s) => [`OpenClaw: ${s.openclaw}${s.detail ? ` (${s.detail})` : ""}`, `Mailbox: ${s.mailbox}`, ...(s.mailboxId ? [`Mailbox ID: ${s.mailboxId}`] : []), `Chats: ${s.chats}`,
        `Phones: ${s.phones.length ? s.phones.map((p) => `\n  ${p.name}${p.online ? " (online)" : ""}${p.alerts ? " (alerts on)" : ""}  ${p.id}`).join("") : "none yet"}`].join("\n"));
      add("pair", "Show a code to scan with your phone", async (i) => `${await QRCode.toString(PAIR_LINK + i.code, { type: "terminal", small: true })}\nOpen Native on your phone, tap Scan code and point it at this. It works once, for 10 minutes.\nOr paste this code:\n${i.code}`);
      add("remove <id>", "Remove a phone", () => "Removed.", (id) => ({ id }));
    }, { descriptors: [{ name: ID, description: "Pair and manage phones", hasSubcommands: true }] });
  },
});
