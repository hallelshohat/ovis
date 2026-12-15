/**
 * A yes-or-no question before something that cannot be undone. Cancel takes the focus, so Enter
 * answers no; Escape and the scrim answer no as well, and Tab stays between the two buttons. Without a deed
 * (`onConfirm`) it only tells what cannot be done here, with Close alone.
 */
import { useId, useEffect, useRef, useState, type ReactNode } from "react";

import { ApiError } from "@ovis/sdk/host";
import { useT } from "../lib/i18n.ts";
import { Button } from "./ui/Button.tsx";
import {
  UiDialog,
  UiDialogBody,
  UiDialogClose,
  UiDialogDescription,
  UiDialogFooter,
  UiDialogHeader,
  UiDialogTitle,
} from "./ui/Dialog.tsx";

export interface ConfirmChoice { label: string; action: string; run: () => Promise<void>; details?: ReactNode }

interface Props {
  title: string;
  body: string;
  choices?: ConfirmChoice[] | undefined;
  confirmLabel?: string;
  onConfirm?: () => void | Promise<void>;
  escalation?: { label: string; code: string; run: () => void | Promise<void> } | undefined;
  onClose: () => void;
  /** what the question also covers, below its body (DevicesPanel: the Tailscale devices a removal keeps out) */
  children?: ReactNode;
}

export function ConfirmDialog({ title, body, confirmLabel, onConfirm, choices, escalation, onClose, children }: Props) {
  const t = useT();
  const id = useId();
  const surface = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const done = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [escalated, setEscalated] = useState(false);
  const [choiceIndex, setChoiceIndex] = useState(0);
  const choice = choices?.[choiceIndex];

  // both buttons disable while the deed runs, which would drop the focus into the page: the
  // dialog itself holds it, and Tab stays put until the dialog goes
  useEffect(() => { if (pending) surface.current?.focus(); }, [pending]);

  const confirm = async (): Promise<void> => {
    const deed = escalated && escalation ? escalation.run : choice?.run ?? onConfirm;
    if (deed === undefined) return;
    setError(null);
    try {
      const outcome = deed();
      if (outcome && typeof (outcome as Promise<void>).then === "function") {
        setPending(true);
        await outcome;
      }
      done.current = true;
    } catch (reason: unknown) {
      setError(reason instanceof ApiError ? reason.detail : reason instanceof Error ? reason.message : String(reason));
      if (!escalated && escalation && reason instanceof ApiError && reason.code === escalation.code) setEscalated(true);
      setPending(false);
    }
  };

  return (
    <UiDialog
      open
      onClose={onClose}
      busy={pending}
      role="alertdialog"
      surfaceRef={surface}
      zIndex="z-[calc(var(--z-modal)+4)]"
      className="confirm-dialog w-[min(100%,420px)] focus:outline-none"
      initialFocus={cancel}
      finalFocus={() => !done.current}
    >
      <UiDialogHeader>
        <UiDialogTitle id={`${id}-title`}>{title}</UiDialogTitle>
      </UiDialogHeader>
      <UiDialogBody>
        <UiDialogDescription className="confirm-body">{body}</UiDialogDescription>
        {children}
          {choice?.details}
          {choices && <fieldset className="confirm-choices grid gap-1 min-w-0 mt-3 mx-0 p-0 border-0 text-sm" aria-labelledby={`${id}-title`} disabled={pending}>
            {choices.map(({ label }, index) => (
              <label key={label} className="flex items-center gap-2 min-h-[var(--control-h)] cursor-pointer">
                <input className="flex-none m-0 accent-accent" type="radio" name={`${id}-choice`} checked={index === choiceIndex} onChange={() => setChoiceIndex(index)} />
                {label}
              </label>
            ))}
          </fieldset>}

        {error && <p className="confirm-error m-0 mt-2 text-xs text-status-blocked [overflow-wrap:anywhere]" role="alert">{error}</p>}
      </UiDialogBody>
      <UiDialogFooter>
        <UiDialogClose ref={cancel} render={<Button />} disabled={pending}>
          {onConfirm === undefined ? t("Close") : t("Cancel")}
        </UiDialogClose>
        {onConfirm !== undefined && (
          <Button variant="danger" disabled={pending} onClick={() => void confirm()}>
            {escalated && escalation ? escalation.label : choice?.action ?? confirmLabel}
          </Button>
        )}
      </UiDialogFooter>
    </UiDialog>
  );
}
