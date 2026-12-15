import { useT } from "../lib/i18n.ts";
import { quickReplyButtons, useSettings } from "../lib/settings.ts";
import "./QuickReplies.css";

export function QuickReplies({ disabled, onSend }: { disabled: boolean; onSend: (reply: string) => void }) {
  const t = useT();
  const { settings } = useSettings();
  if (!settings.showQuickReplies) return null;
  const replies = quickReplyButtons(settings);
  if (replies.length === 0) return null;

  return <div className="composer-quick" role="group" aria-label={t("Quick replies")}>
    {replies.map((reply, index) => <button key={`${index}:${reply}`} type="button" className="composer-quick-reply"
      title={t("Send “{reply}”", { reply })} disabled={disabled} onClick={() => onSend(reply)}>
      {reply}
    </button>)}
  </div>;
}
