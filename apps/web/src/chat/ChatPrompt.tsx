import { useEffect, useState } from "react";
import type { InteractivePrompt, PromptAnswer } from "../../../../packages/protocol/protocol.ts";
import { Markdown } from "../components/Markdown.tsx";
import { answerPanePrompt, fetchPanePrompt } from "../lib/api.ts";
import { useT } from "../lib/i18n.ts";

export function ChatPrompt({ machineId, paneId, readOnly }: { machineId: string; paneId: string; readOnly: boolean }) {
  const t = useT();
  const [prompt, setPrompt] = useState<InteractivePrompt | null>(null);
  const [waiting, setWaiting] = useState(true);
  const [revision, setRevision] = useState(0);
  const refresh = () => { setWaiting(true); setRevision((current) => current + 1); };
  useEffect(() => {
    const lifetime = new AbortController();
    const timer = setTimeout(() => lifetime.abort("timeout"), 3_000);
    void fetchPanePrompt(paneId, machineId, lifetime.signal).then((current) => {
      if (!lifetime.signal.aborted) setPrompt(current);
    }).catch(() => {
      if (lifetime.signal.reason !== "unmounted") setPrompt(null);
    }).finally(() => {
      clearTimeout(timer);
      if (lifetime.signal.reason !== "unmounted") setWaiting(false);
    });
    return () => { clearTimeout(timer); lifetime.abort("unmounted"); };
  }, [machineId, paneId, revision]);

  return <div className="next-chat-prompt">
    {prompt ? <Question key={prompt.id} prompt={prompt} locked={readOnly || waiting}
      answer={(choice) => answerPanePrompt({ pane_id: paneId, prompt_id: prompt.id, ...choice }, machineId)}
      refresh={refresh} />
      : <div role="status">{t("Waiting for input")} {!waiting && <button type="button" onClick={refresh}>{t("Try again")}</button>}</div>}
  </div>;
}

type Choice = Omit<PromptAnswer, "pane_id" | "prompt_id">;

function Question({ prompt, locked, answer, refresh }: {
  prompt: InteractivePrompt; locked: boolean; answer: (choice: Choice) => Promise<void>; refresh: () => void;
}) {
  const t = useT();
  const [selection, setSelection] = useState<number[]>(prompt.default_option_indices ?? []);
  const [custom, setCustom] = useState(prompt.default_custom_text ?? "");
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState(false);
  const disabled = locked || sending;

  async function submit(choice: Choice): Promise<void> {
    if (disabled) return;
    setSending(true);
    setProblem(false);
    try {
      await answer(choice);
      refresh();
    } catch { setProblem(true); }
    finally { setSending(false); }
  }

  return <div className="next-chat-question">
    <strong>{prompt.title}</strong>
    {prompt.question && <Markdown>{prompt.question}</Markdown>}
    {prompt.body && <Markdown>{prompt.body}</Markdown>}
    {prompt.answers?.map((entry, index) => <p key={index}>{entry.question} {entry.answer}</p>)}
    <div className="next-chat-choices">
      {prompt.options.map((option, index) => {
        if (index === prompt.custom_option_index) return null;
        if (!prompt.multi_select) return <button key={index} type="button" disabled={disabled} title={option.description ?? undefined}
          onClick={() => { void submit({ option_index: index }); }}>{option.label}</button>;
        const checked = selection.includes(index);
        return <label key={index} title={option.description ?? undefined}>
          <input type="checkbox" checked={checked} disabled={disabled} onChange={() =>
            setSelection((current) => checked ? current.filter((optionIndex) => optionIndex !== index) : [...current, index])} />{option.label}
        </label>;
      })}
    </div>
    {prompt.custom_option_index !== null && <textarea value={custom} rows={2} disabled={disabled}
      aria-label={t("Your answer")} onChange={(event) => setCustom(event.currentTarget.value)} />}
    {(prompt.multi_select || prompt.custom_option_index !== null) && <button type="button"
      disabled={disabled || (!selection.length && !custom.trim() && !prompt.optional)} onClick={() => {
        void submit({ ...(prompt.multi_select ? { option_indices: selection } : {}), ...(custom.trim() ? { custom_text: custom.trim() } : {}) });
      }}>{t("Send")}</button>}
    {prompt.can_step_back && <button type="button" disabled={disabled} onClick={() => { void submit({ step_back: true }); }}>{t("Previous question")}</button>}
    {prompt.can_step_next && <button type="button" disabled={disabled} onClick={() => { void submit({ step_next: true }); }}>{t("Next question")}</button>}
    {problem && <div role="status">{t("The question on screen changed; check it and answer again.")} <button type="button" onClick={refresh}>{t("Try again")}</button></div>}
  </div>;
}
