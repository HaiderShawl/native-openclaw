// A tool that lets the agent show the person a message to send, as a card in Native. It sends nothing itself:
// if the person presses Send, that arrives as an ordinary message from them, with the exact words.
import { MAX_BODY, toDraft } from "@native/shared/drafts";
import { DRAFT_TOOL } from "../connector/history.mjs";

const text = (description) => ({ type: "string", description });
const reply = (t) => ({ content: [{ type: "text", text: t }], details: {} });
const tool = {
  name: DRAFT_TOOL,
  label: "Show a draft",
  description: "Show the person an email or message you suggest they send, as a card with Edit and Send buttons in the Native app. This does not send anything.",
  parameters: {
    type: "object", additionalProperties: false, required: ["to", "body"],
    properties: {
      to: text("Who it's for: full email address, phone number, or name. Separate several with commas."),
      cc: text("Cc addresses, if any."), bcc: text("Bcc addresses, if any."),
      from: text("The address or account it goes out from, if you know it."),
      subject: text("Subject line. Emails only."),
      body: { ...text(`The full message, as plain text, ready to send. At most ${MAX_BODY} characters.`), maxLength: MAX_BODY },
      about: text("Short title: who it's to and what it's about."),
      why: text("One sentence: what it answers and what the draft says."),
      app: text("The app it goes out through, such as Gmail or WhatsApp."),
      source: text("https link to the message it answers, if there is one."),
    },
  },
  async execute(_id, args) {
    if (args?.body?.length > MAX_BODY) return reply(`Not shown: the body is over ${MAX_BODY} characters. Shorten it and try again.`);
    const d = toDraft(args); if (!d) return reply("Not shown: it needs who it's for and the words to send.");
    if (d.cut) return reply("Not shown: part of it is missing or too long. To, Cc, Bcc and From can each hold up to 2,500 characters, and the subject 500. Split a longer list into several drafts.");
    return reply("The person now sees this draft with Edit and Send buttons. Nothing has been sent. Don't repeat the draft in your reply. Don't send it unless they ask you to: if they press Send, you get a message from them with the final words, which they may have changed.");
  },
};
/** Not offered in chats held in another app, such as Telegram: the card wouldn't be seen there. */
export const draftTool = (context) => { const on = context?.deliveryContext?.channel ?? context?.messageChannel; return !on || /^(webchat|internal)$/i.test(on) ? tool : null; };
draftTool.NAME = DRAFT_TOOL;
draftTool.GUIDE = `When you suggest an email or message for the person to send, call \`${DRAFT_TOOL}\` once for each draft instead of writing the draft in your reply. It only shows the draft.`;
