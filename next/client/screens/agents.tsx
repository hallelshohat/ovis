import { BellOff, ChevronDown, ChevronRight, Clock } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { leftOf } from "../../protocol/context.ts";
import type { Status } from "../../protocol/v1.ts";
import { familiesOf, inOrder, keepOrder, type Order, orderNow } from "../agent-order.ts";
import { saved, subscribeSettings } from "../settings.ts";
import { FOLDED, foldedGroups, groupNameOf, groupsNow, REGROUPED } from "../groups.ts";
import { later } from "../later.ts";
import { More } from "../more.tsx";
import { joins } from "../moves.ts";
import type { Sent } from "../outbox.ts";
import { Mark, useNow } from "../parts.tsx";
import { linkTo, questionIn } from "../pcs.ts";
import { remember } from "../remember.ts";
import { shows } from "../used.ts";
import { isOwn } from "../way.ts";
import { age, t } from "../words.ts";
import { nameOf } from "../workspaces.ts";
import { Asks, Behind, BUTTON, keyOf, type Place, ROW, SMALL, State, Time, TREE } from "./rows.tsx";

/** How agents stand, as they are grouped: who waits for somebody first. */
const GROUPS = ["blocked", "done", "working", "unknown", "idle"] as const;
type Group = typeof GROUPS[number];
/** An agent stands with its helpers where the one of them stands that most needs somebody; what still works is not done. */
const URGENCY: readonly Group[] = ["blocked", "working", "done", "unknown", "idle"];
const INK: Record<Group, string> = { blocked: "text-blocked", done: "text-done", working: "text-working", unknown: "text-dim", idle: "text-dim" };

/** An agent and the helpers it has started, and how the one of them stands that most needs somebody. */
interface Family { agent: Place; helpers: Place[]; now: Group }

/** Who came while the rows are held stands here, below all others and without a head. */
const NEW = "new";
/** What somebody pinned stands here, above all others. */
const PINNED = "pinned";
/** Before the name of a group that somebody made, or before nothing for the agents in none. */
const NAMED = "group:";
/** Where an agent stood, and whether its row was there to be seen. */
interface Stood { part: string; at: number; seen: boolean }
/** The rows as they stood when the pointer or a finger came, and what somebody has unfolded since: where each agent stood, whom there was, and who showed though it was folded away. */
interface Held { at: Map<string, Stood>; /** Whoever comes stands behind all of those. */ next: number; /** The heads there were. */ heads: ReadonlySet<string>; known: ReadonlySet<string>; asking: ReadonlySet<string>; chosen: string | undefined }

/** The words of what is left of its context. */
const useTold = later(() => import("../ring.tsx"));
const showsContext = (): boolean => saved("ovis:sidebar-context") === true;

/** Every agent, by how it stands or as somebody chose, each with its helpers under it. `searching`: what is looked for shows also where it was folded away. */
export function Agents({ places, pinned, statusOf, chosen, searching, sent, open: shown, turn, isOpen, fold, menuOf, asks }: {
  places: readonly Place[]; /** By their keys, in their order. */ pinned: readonly string[]; statusOf: (place: Place) => Status; chosen: string | undefined; searching: boolean; sent: readonly Sent[];
  open: boolean; turn: () => void; isOpen: (key: string, usual?: boolean) => boolean; fold: (key: string, open: boolean) => void; menuOf: (place: Place) => string | undefined; /** That menu is here. */ asks: boolean;
}) {
  const now = useNow(), [order, setOrder] = useState(orderNow), shares = useSyncExternalStore(subscribeSettings, showsContext), told = useTold(shares), [held, setHeld] = useState<Held | null>(null), letting = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [groups, setGroups] = useState(groupsNow), [folded, setFolded] = useState(foldedGroups);
  // the settings lie over the list, and have the same choice
  useEffect(() => subscribeSettings(() => { setOrder(orderNow()); setGroups(groupsNow()); setFolded(foldedGroups()); }), []);
  const foldGroup = (name: string, open: boolean): void => { const next = [...foldedGroups().filter((one) => one !== name), ...open ? [] : [name]]; remember(FOLDED, JSON.stringify(next)); setFolded(next); };
  // whoever puts one into another group sees it go at once
  useEffect(() => {
    const went = (event: Event): void => { setHeld(null); foldGroup((event as CustomEvent<string | null>).detail ?? "", true); };
    addEventListener(REGROUPED, went);
    return () => removeEventListener(REGROUPED, went);
  }, []);
  const groupOf = (place: Place): Group => place.pane.failed ? "blocked" : statusOf(place);
  const byKey = new Map(places.map((place) => [keyOf(place), place])), isPinned = (place: Place): boolean => pinned.includes(keyOf(place));
  const families = familiesOf(places, (place) => place.pane.parent === undefined || isPinned(place) ? undefined : byKey.get(`${place.pc.address}|${place.pane.parent}`))
    .map(([agent, ...helpers]): Family => ({ agent: agent!, helpers, now: URGENCY.find((group) => [agent!, ...helpers].some((place) => groupOf(place) === group))! }));
  const asking = places.filter((place) => groupOf(place) === "blocked").length;
  /** What is open beside the list stays in sight, and while the rows are held also what was. */
  const isHere = (place: Place): boolean => [chosen, held?.chosen].includes(keyOf(place));
  const hasHere = ({ agent, helpers }: Family): boolean => [agent, ...helpers].some(isHere);

  const inGroup = new Map(families.map((family) => [family, groups && groupNameOf(groups, family.agent.pc, family.agent.pane)]));
  /** The heads are those of the groups once one of them has an agent, and the order holds within each. */
  const named = [...inGroup.values()].some((name) => name !== null) ? groups!.names : null, by = named ? null : order.by;
  /** Under which head an agent stands; without a name there is none. */
  const partOf = (family: Family): string => named ? NAMED + (inGroup.get(family) ?? "") : ofOrder(family);
  const ofOrder = ({ agent, now }: Family): string => order.by === "state" ? now : order.by === "workspace" ? `${agent.pc.address}|${agent.workspace.id}` : order.by === "waiting" && now === "idle" ? now : "";
  const isPartOpen = (part: string): boolean => searching || (part === "idle" ? isOpen("ready", false) : part.startsWith(NAMED) ? !folded.includes(part.slice(NAMED.length)) : isOpen(`agents:${part}`));
  const compare = inOrder(order), ranked = ({ agent: { pane }, now }: Family) => ({ title: pane.title, since: pane.since, asks: now === "blocked" });
  // what else has heads of its own comes in the order of those
  const rank = ({ now }: Family): number => !named ? 0 : order.by === "state" ? GROUPS.indexOf(now) : order.by === "waiting" ? Number(now === "idle") : 0;
  const stand = [...families].sort((a, b) => rank(a) - rank(b) || compare(ranked(a), ranked(b))).map((family) => {
    // whoever pins one, or no more, sees it go at once
    if (isPinned(family.agent)) return { family, part: PINNED, at: pinned.indexOf(keyOf(family.agent)) };
    const part = partOf(family), stood = held?.at.get(keyOf(family.agent));
    if (stood?.part === PINNED) return { family, part, at: Number.MAX_SAFE_INTEGER };
    // one in a closed part is not seen, and comes out below all others when it begins to need somebody
    return stood && (stood.seen || stood.part === part) ? { family, part: stood.part, at: stood.at } : { family, part: held && isPartOpen(part) ? NEW : part, at: Number.MAX_SAFE_INTEGER };
  });
  /** While the rows are held their heads stand as they stood, one that comes stands below them all, and that of the ready ones stays though the last has begun to work. */
  const isLate = (part: string): boolean => held !== null && part !== NEW && part !== PINNED && !held.heads.has(part);
  const parts = [...new Set([PINNED, ...held?.heads ?? [], ...named ? [...named, ""].map((name) => NAMED + name) : by === "state" ? GROUPS : by === "waiting" ? ["", "idle"] : [], ...stand.map(({ part }) => part).filter((part) => part !== NEW), NEW])].sort((a, b) => Number(isLate(a)) - Number(isLate(b)))
    .map((part) => ({ part, those: stand.filter((one) => one.part === part).sort((a, b) => a.at - b.at).map(({ family }) => family) })).filter(({ part, those }) => those.length > 0 || (part === "idle" && held?.heads.has(part)));

  const isSeen = (part: string, family: Family): boolean => part === NEW || isPartOpen(part) || hasHere(family);
  // who has come since or was unfolded keeps that place too
  useEffect(() => {
    if (held) for (const { part, those } of parts) for (const family of those) {
      const key = keyOf(family.agent), stood = held.at.get(key);
      held.at.set(key, { part, at: stood?.part === part ? stood.at : held.next++, seen: isSeen(part, family) });
    }
  });
  const hold = (): void => {
    clearTimeout(letting.current);
    setHeld({
      at: new Map(parts.flatMap(({ part, those }) => those.map((family, at) => [keyOf(family.agent), { part, at, seen: isSeen(part, family) }] as const))), next: places.length, heads: new Set(parts.map(({ part }) => part)),
      known: new Set(byKey.keys()), asking: new Set(places.filter((place) => groupOf(place) === "blocked").map(keyOf)), chosen,
    });
  };
  /** A finger often comes back at once, so its rows wait a moment longer. */
  const letGo = (ms: number): void => { clearTimeout(letting.current); letting.current = setTimeout(() => setHeld(null), ms); };
  // in Safari a pointer that goes out through the menu of the orders is never said to have left the agents
  const section = useRef<HTMLElement>(null), isHeld = held !== null;
  useEffect(() => {
    if (!isHeld) return;
    const move = ({ pointerType, clientX: x, clientY: y }: PointerEvent): void => {
      const box = section.current?.getBoundingClientRect();
      if (pointerType !== "touch" && box && (x < box.left || x > box.right || y < box.top || y > box.bottom)) letGo(0);
    };
    addEventListener("pointermove", move);
    return () => removeEventListener("pointermove", move);
  }, [isHeld]);
  const arrange = (change: Partial<Order>): void => { const next = { ...order, ...change }; setOrder(next); keepOrder(next); setHeld(null); };

  // a row that goes to another part is made anew, and takes along what the keyboard was at
  const at = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (at.current === null || document.activeElement !== document.body) return;
    const link = section.current?.querySelector<HTMLElement>(`a[href=${JSON.stringify(at.current)}]`);
    if (link) link.focus({ preventScroll: true }); else at.current = null;
  });

  /** What it waits for, in a few lines. */
  const asksOf = ({ pc, pane }: Place): string => {
    const asks = pc.connection === "live" ? questionIn(pc, pane.id) : undefined, text = [asks?.text, asks?.about].filter(Boolean).join("\n");
    return text.length > 300 ? `${text.slice(0, 299)}…` : text;
  };
  const row = (place: Place, helpers?: readonly Place[], open = false): ReactNode => {
    const { pc, workspace, pane } = place, key = keyOf(place), status = statusOf(place), current = chosen === key, helps = helpers === undefined, id = `agent-${encodeURIComponent(key)}`;
    const behind = [...by === "workspace" && !isPinned(place) ? [] : [nameOf(workspace), pc.id !== null && pc.name], pane.topic].filter((text) => text && text !== pane.title).join(" · "), time = pane.since !== undefined && status !== "unknown" && age(now - pane.since), context = shares ? pane.context : undefined, left = context && leftOf(context);
    // the link lies over all of the row, and under the button in it
    return <div data-menu={menuOf(place)} className={`${ROW} relative touch:min-h-11 ${current ? "bg-row font-semibold text-strong" : "hover:bg-row-hover"} ${helps ? "min-h-6.5 pl-8" : "min-h-7"}`}>
      <a id={id} href={linkTo(pc, pane.id)} aria-labelledby={`${id} ${id}-now`} aria-current={current ? "page" : undefined} title={[[pane.title, behind, time].filter(Boolean).join(" · "), context && told?.says(context), asksOf(place)].filter(Boolean).join("\n")} className={`flex min-w-0 flex-1 items-center gap-2 rounded-md after:absolute after:inset-0 after:rounded-md ${current ? "" : helps || (status === "idle" && !pane.failed && (isPinned(place) || (by !== "state" && by !== "waiting"))) ? "text-name" : "text-text"}`}>
        <Mark agent={pane.agent} size={helps ? 14 : 16} tint="text-text" /><span className="title min-w-0 truncate leading-5">{pane.title}</span><Behind lit={current} time={shares && !helps && time}>{!helps && behind}</Behind>
      </a>
      {helpers && helpers.length > 0 && <button type="button" className="relative -mx-1 grid size-6 flex-none place-items-center rounded-sm text-dim hover:bg-hover touch:size-11" aria-label={t.helpersOf(pane.title)} aria-expanded={open} onClick={() => fold(`helpers:${key}`, !open)}>{open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</button>}
      <span id={`${id}-now`} className="contents">{pane.quiet && <BellOff size={12} className="flex-none text-faint" role="img" aria-label={t.muted} />}{!shares && !helps && time && <Time lit={current}>{time}</Time>}
        {/* behind a time its place is kept where nobody knows it, so that those stand in one line */}
        {shares && (left !== undefined || (!helps && time)) && <small className={`flex-none text-right tabular-nums ${SMALL} ${!helps && time ? "min-w-[2.85em]" : ""} ${left !== undefined && left <= 20 ? "text-blocked" : "text-dim"}`} {...context && { role: "img", "aria-label": told?.says(context) }}>{left !== undefined && `${left}%`}</small>}<State place={place} status={status} sent={sent} /></span>
      {asks && menuOf(place) && <Asks name={pane.title} />}
    </div>;
  };
  const family = ({ agent, helpers }: Family): ReactNode => {
    const key = keyOf(agent), open = searching || isOpen(`helpers:${key}`);
    // folded away, one still comes out while it asks
    const seen = helpers.filter((place) => (!held || held.known.has(keyOf(place))) && (open || isHere(place) || (held ? held.asking.has(keyOf(place)) : groupOf(place) === "blocked")));
    return <li key={key} ref={joins}>{row(agent, helpers, open)}{seen.length > 0 && <ul>{seen.map((place) => <li key={keyOf(place)} ref={joins} className={TREE}>{row(place)}</li>)}</ul>}</li>;
  };

  const Arrow = shown ? ChevronDown : ChevronRight;
  return <section ref={section} className={`agents flex flex-col ${shown ? "min-h-22.5 flex-1 basis-0" : "flex-none"}`} onFocus={({ target }) => { at.current = target.closest("li")?.querySelector("a")?.getAttribute("href") ?? null; }} onBlur={({ target }) => { if (document.activeElement !== target) at.current = null; }} onPointerEnter={hold} onPointerMove={({ target, currentTarget }) => { if (!held && currentTarget.contains(target as Node)) hold(); }} onPointerLeave={({ pointerType }) => { if (pointerType !== "touch") letGo(0); }} onTouchEnd={() => letGo(1_000)} onTouchCancel={() => letGo(1_000)}>
    <div className="flex h-9 flex-none items-center px-2 text-dim touch:h-12">
      <h2 className="min-w-0 flex-1"><button type="button" className={`group h-7 hover:bg-row-hover touch:h-11 ${ROW} ${SMALL}`} aria-expanded={shown} onClick={turn}>{t.agents}<span className="text-faint tabular-nums">{families.length}</span>
        {/* folded, it still says at once that somebody asks, and where they do not stand on top */}
        {shown && asking > 0 && by !== "state" && by !== "waiting" && <span className="text-blocked">{t.needYou(asking)}</span>}
        <Arrow size={14} className={shown ? "opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100" : ""} />
        {!shown && asking > 0 && <b className="ml-auto min-w-4 rounded-full bg-blocked px-1 text-center text-xs/4 font-semibold text-bg" role="img" aria-label={t.needYou(asking)}>{asking}</b>}</button></h2>
      <Arrange order={order} arrange={arrange} />
    </div>
    {/* Chrome would scroll all rows up for one that comes below them */}
    {shown && <div className={`scrolls min-h-0 flex-1 pb-2 pl-2 ${held ? "[overflow-anchor:none]" : ""}`}>{parts.map(({ part, those }) => {
      const open = part === NEW || isPartOpen(part), group = GROUPS.find((one) => one === part), name = part.startsWith(NAMED) ? part.slice(NAMED.length) : null, space = by === "workspace" && name === null && part !== NEW && part !== PINNED ? those[0]?.agent : undefined, title = name === null ? space && nameOf(space.workspace) : name || t.noGroup, Arrow = open ? ChevronDown : ChevronRight;
      const urgent = those.flatMap(({ agent, helpers }) => [agent, ...helpers]).sort((a, b) => URGENCY.indexOf(groupOf(a)) - URGENCY.indexOf(groupOf(b)))[0]!, count = <span className="text-faint tabular-nums">{those.length}</span>;
      const head = `min-h-6.5 hover:bg-row-hover touch:min-h-11 ${ROW} ${SMALL} text-dim`;
      return <section key={part} {...part === PINNED && those.some(({ agent }) => isOwn(agent.pc.address)) && shows("agent_pinned")} className={`not-first:pt-1 ${part === "" ? "not-first:mt-1 not-first:border-t not-first:border-hair" : ""}`} aria-label={group ? t.groups[group] : part === PINNED ? t.pinned : title ?? t.agents}>
        {group === "idle" ? <h3><button type="button" className={head} aria-expanded={open} onClick={() => fold("ready", !open)}>{t.groups.idle}{count}<Arrow size={14} className="-mr-px ml-auto" /></button></h3>
          : group || part === PINNED ? <h3 className={`min-h-6.5 touch:min-h-8 ${ROW} ${SMALL} ${group ? INK[group] : "text-dim"}`}>{group ? t.groups[group] : t.pinned}{count}</h3>
          : title !== undefined && <h3><button type="button" className={`group ${head}`} aria-expanded={open} onClick={() => name === null ? fold(`agents:${part}`, !open) : foldGroup(name, !open)}><span className="min-w-0 truncate">{title}</span>{space && space.pc.id !== null && <span className="flex-none text-faint">{space.pc.name}</span>}{(!open || name !== null) && count}
            <span className="ml-auto flex items-center gap-2">{!open && <State place={urgent} status={statusOf(urgent)} sent={sent} />}<Arrow size={14} className={`-mx-px ${open ? "opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 touch:opacity-100" : ""}`} /></span></button></h3>}
        <ul>{those.filter((each) => open || hasHere(each)).map(family)}</ul>
      </section>;
    })}</div>}
  </section>;
}

export const useArrange = later(() => import("./arrange.tsx"));
/** The clock at the head of the agents: how they stand, and what there is to say more of the order that holds. */
function Arrange({ order, arrange }: { order: Order; arrange: (change: Partial<Order>) => void }) {
  const part = useArrange(), Now = part ? part.ICONS[order.by] : order.by === "state" && Clock;
  return <More label={`${t.sortAgents}: ${t.orders[order.by]}`} align="start" look={`${BUTTON} aria-expanded:bg-hover`} trigger={Now && <Now size={16} />} choices={part?.choicesOf(order, arrange) ?? []} />;
}
