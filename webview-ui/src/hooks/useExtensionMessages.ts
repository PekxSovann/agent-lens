import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type {
  ChatMessage,
  Debate,
  DebateState,
  Directory,
  EndedAgent,
  HooksConsentRequest,
  ReplyPending,
  ScheduleList,
  TokenCounts,
} from '../../../core/src/messages.js';
import { handleCastMessage } from '../characters/castMessages.js';
import { castStore } from '../characters/castStore.js';
import { startOfficeSync } from '../characters/officeSprites.js';
import {
  type ActivitySeen,
  applyAgentTokens,
  dropAgentTokens,
  freshActivity,
  pushNote,
} from '../components/board.js';
import { cardOrderOf } from '../components/cardBar.js';
import {
  clearToolError,
  clearToolErrorsOf,
  type ToolErrors,
  upsertCard,
} from '../components/replies.js';
import { playDoneSound, playPermissionSound, setSoundEnabled } from '../notificationSound.js';
import { badgeKey } from '../office/badge.js';
import { debaterIds, dropStampsOf, type ReviewStamp, stampOf } from '../office/challenges.js';
import { clearAgentContextUsed, setAgentContextUsed } from '../office/contextGauge.js';
import type { ExistingAgentMeta, PendingAgent } from '../office/engine/existingAgents.js';
import {
  reconcileExistingAgents,
  restoreAgent,
  staleAgentIds,
} from '../office/engine/existingAgents.js';
import type { OfficeState } from '../office/engine/officeState.js';
import { setGhostHeadlessAgents as setRendererGhostHeadlessAgents } from '../office/engine/renderer.js';
import { setFloorSprites } from '../office/floorTiles.js';
import { buildDynamicCatalog } from '../office/layout/furnitureCatalog.js';
import { migrateLayoutColors } from '../office/layout/layoutSerializer.js';
import { setCarpetSprites } from '../office/sprites/carpetTiles.js';
import { setPetTemplates } from '../office/sprites/petSpriteData.js';
import {
  extractToolName,
  isSubagentToolName,
  setProviderCapabilities,
} from '../office/toolUtils.js';
import type { OfficeLayout, ToolActivity } from '../office/types.js';
import { setWallSprites } from '../office/wallTiles.js';
import { isBrowserRuntime, isE2E } from '../runtime.js';
import { transport } from '../transport/index.js';
import { onReconnect } from '../transport/onReconnect.js';
import { handleUsageMessage } from '../usage/usageStore.js';

/**
 * A Headless agent is one the office adopted from outside (`claude -p`, a session
 * picked up by Watch All Sessions) and therefore has no terminal to focus. Its
 * character renders translucent so it reads as untouchable at a glance.
 *
 * Standalone is exempt: that adapter has no terminals at all, so every agent
 * would qualify and the cue would distinguish nothing.
 */
const isHeadlessAgent = (isExternal: boolean | undefined): boolean =>
  isExternal === true && !isBrowserRuntime;

export interface SubagentCharacter {
  id: number;
  parentAgentId: number;
  parentToolId: string;
  label: string;
}

interface FurnitureAsset {
  id: string;
  name: string;
  label: string;
  category: string;
  file: string;
  width: number;
  height: number;
  footprintW: number;
  footprintH: number;
  isDesk: boolean;
  canPlaceOnWalls: boolean;
  groupId?: string;
  canPlaceOnSurfaces?: boolean;
  backgroundTiles?: number;
  orientation?: string;
  state?: string;
  mirrorSide?: boolean;
  rotationScheme?: string;
  animationGroup?: string;
  frame?: number;
}

/** A Directory as the wire carries it (core/asyncapi.yaml documents its fields). */
export type { Directory };

/** A refused saveDirectory, shown inline in the Directory modal. `seq` rises
 *  with every rejection so a repeat of the same one still reads as new. */
export interface DirectoryRejection {
  path: string;
  reason: string;
  seq: number;
}

/** An accepted saveDirectory, acked to this office alone: the entry as the host
 *  stored it (its name may not be anything this office typed). `seq` rises with
 *  every ack, like DirectoryRejection's. */
export interface DirectorySaved {
  directory: Directory;
  seq: number;
}

interface ExtensionMessageState {
  /** When an agent last sent news (any agent/sub-agent message under its id): the board's "maybe stuck". */
  activityAt: (id: number) => number | undefined;
  agents: number[];
  selectedAgent: number | null;
  agentTools: Record<number, ToolActivity[]>;
  agentStatuses: Record<number, string>;
  /** Agents idle waiting on the owner's reply (agentStatus waiting + awaitingInput). */
  agentAwaitingInput: Record<number, boolean>;
  /** Characters showing a permission bubble (agents and sub-agents): the office's
   *  bubbles mirrored in React state, so the Needs-you board re-renders with them. */
  permissionBubbles: Record<number, true>;
  /** Recently ended agents (endedAgents), for the Needs-you board. */
  endedAgents: EndedAgent[];
  /** Last review verdict per character (badgeKey), for its stamp and board row. */
  reviewStamps: Record<string, ReviewStamp>;
  /** Review rounds per lead: reviewer → count. */
  reviewRounds: Record<number, Record<string, number>>;
  /** Debates running now, one per lead (debateState), for the board's Debate lines. */
  debates: Debate[];
  /** Scheduled agents found locally (tokened offices only; null: not sent). */
  schedules: ScheduleList | null;
  /** Failed tool calls by badgeKey, until that agent's next tool or turn end. */
  toolErrors: ToolErrors;
  /** Answer cards waiting on the owner (--allow-control, tokened offices only). */
  replyCards: ReplyPending[];
  /** Messages the owner sent to leads, newest last (--allow-control, tokened offices only). */
  chatMessages: ChatMessage[];
  /** This office may message leads (chatAllowed in officeAccess). */
  chatAllowed: boolean;
  /** Latch: true once an agent has had any activity (first tool or status). */
  agentSeenActivity: Record<number, boolean>;
  subagentTools: Record<number, Record<string, ToolActivity[]>>;
  subagentCharacters: SubagentCharacter[];
  layoutReady: boolean;
  layoutWasReset: boolean;
  loadedAssets?: { catalog: FurnitureAsset[]; sprites: Record<string, string[][]> };
  directories: Directory[];
  /** Last refused saveDirectory/removeDirectory. The Directory modal shows it
   *  inline. */
  directoryRejection: DirectoryRejection | null;
  /** Last accepted saveDirectory from this office: what closes the modal and
   *  keys its Area mapping. */
  directorySaved: DirectorySaved | null;
  /** Paths the host recovered from past sessions, offered as taps in the
   *  Directory modal. Refreshed every time the modal asks. */
  directorySuggestions: string[];
  /** Distinct directoryNames seen across agents this session — source for the Areas Directory dropdown. */
  agentDirectoryNames: string[];
  externalAssetDirectories: string[];
  lastSeenVersion: string;
  extensionVersion: string;
  watchAllSessions: boolean;
  setWatchAllSessions: (v: boolean) => void;
  alwaysShowLabels: boolean;
  ghostHeadlessAgents: boolean;
  setGhostHeadlessAgents: (v: boolean) => void;
  hooksEnabled: boolean;
  setHooksEnabled: (v: boolean) => void;
  /** Actual install state per provider (hooksStatus messages) — absent/false
   *  while first-run consent is pending, unlike hooksEnabled which defaults
   *  true. Keyed by providerId; today's Settings checkbox reads 'claude'. */
  hooksInstalled: Record<string, boolean>;
  /** Bumped per provider on every hooksStatus message. `hooksInstalled` alone cannot say "the server answered": a
   *  failed install re-reports the `false` already held, so no effect runs. The Intro needs the ARRIVAL to tell a
   *  pending install from a failed one, per provider — A's status is never a verdict on B's install. */
  hooksStatusSeq: Record<string, number>;
  hooksInfoShown: boolean;
  /** First-run consent ask (hooksConsentRequest). Non-null while the server waits on an answer; carries the provider
   *  and the server's exact disclosure copy, so the consent step renders the terms being approved with no client
   *  duplicate to drift. Cleared on answer/dismissal, and by a matching provider's hooksStatus installed=true. */
  consentRequest: HooksConsentRequest | null;
  dismissConsentRequest: (providerId: string | null) => void;
  // Areas
  areaMappings: Record<string, string[]>;
  setAreaMappings: (m: Record<string, string[]>) => void;
  showAreas: boolean;
  setShowAreas: (v: boolean) => void;
  /** Running token totals (agentTokens), by badgeKey: an agent, or a sub-agent by parent + tool. */
  agentTokens: Record<string, TokenCounts>;
  /** Recent agentNotes per badgeKey (an agent, or a sub-agent by parent + tool), oldest first. */
  agentNotes: Record<string, string[]>;
  /** Persisted: token counts next to the office badges. */
  showTokens: boolean;
  setShowTokens: (v: boolean) => void;
  /** Persisted permission posture for this host; the host applies it at launch. */
  bypassPermissions: boolean;
  setBypassPermissions: (v: boolean) => void;
  /** Whether the host lists its own Directories (workspace folders / start directory). */
  showHostDirectories: boolean;
  setShowHostDirectories: (v: boolean) => void;
  /** A read-only office (standalone without the server token): every change it
   *  sends is refused, so the UI hides the controls that would send one. */
  officeReadOnly: boolean;
  /** Agent control allowed (--allow-control); false hides what the server refuses. */
  controlAllowed: boolean;
  // Terminal (standalone only; always false/empty under VS Code, which owns its
  // own terminals and never sends these messages)
  terminalAvailable: boolean;
  terminalUnavailableReason: string | null;
  /** Agent ids with a live server-side PTY, in the order they opened. */
  terminalAgentIds: number[];
  /** The agents that get a card, in the card order every client shares:
   *  `agents` minus Teammates, the server's order first, newer agents after. */
  cardAgents: number[];
  /** Reorder the cards (a finished drag): shown at once, saved by the server,
   *  which tells every open office. */
  saveCardOrder: (order: number[]) => void;
}

/** Drop one key from a keyed-by-agent record without touching identity when
 *  the key is absent (so React skips the re-render). */
function omitKey<T>(record: Record<number, T>, id: number): Record<number, T> {
  if (!(id in record)) return record;
  const next = { ...record };
  delete next[id];
  return next;
}

function saveAgentSeats(os: OfficeState): void {
  transport.send({ type: 'saveAgentSeats', seats: os.getPersistableSeats() });
}

export function useExtensionMessages(
  getOfficeState: () => OfficeState,
  onLayoutLoaded?: (layout: OfficeLayout) => void,
  isEditDirty?: () => boolean,
): ExtensionMessageState {
  const [agents, setAgents] = useState<number[]>([]);
  const [selectedAgent, setSelectedAgent] = useState<number | null>(null);
  const [agentTools, setAgentTools] = useState<Record<number, ToolActivity[]>>({});
  const [agentStatuses, setAgentStatuses] = useState<Record<number, string>>({});
  const [agentAwaitingInput, setAgentAwaitingInput] = useState<Record<number, boolean>>({});
  const [endedAgents, setEndedAgents] = useState<EndedAgent[]>([]);
  const [reviewStamps, setReviewStamps] = useState<Record<string, ReviewStamp>>({});
  const [reviewRounds, setReviewRounds] = useState<Record<number, Record<string, number>>>({});
  const [debates, setDebates] = useState<Debate[]>([]);
  const [schedules, setSchedules] = useState<ScheduleList | null>(null);
  const [toolErrors, setToolErrors] = useState<ToolErrors>({});
  const [replyCards, setReplyCards] = useState<ReplyPending[]>([]);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatAllowed, setChatAllowed] = useState(false);
  const [permissionBubbles, setPermissionBubbles] = useState<Record<number, true>>({});
  const [agentSeenActivity, setAgentSeenActivity] = useState<Record<number, boolean>>({});
  const markSeenActivity = (id: number) =>
    setAgentSeenActivity((prev) => (prev[id] ? prev : { ...prev, [id]: true }));
  const [subagentTools, setSubagentTools] = useState<
    Record<number, Record<string, ToolActivity[]>>
  >({});
  const [subagentCharacters, setSubagentCharacters] = useState<SubagentCharacter[]>([]);
  const [layoutReady, setLayoutReady] = useState(false);
  const [layoutWasReset, setLayoutWasReset] = useState(false);
  const [loadedAssets, setLoadedAssets] = useState<
    { catalog: FurnitureAsset[]; sprites: Record<string, string[][]> } | undefined
  >();
  const [directories, setDirectories] = useState<Directory[]>([]);
  const [directoryRejection, setDirectoryRejection] = useState<DirectoryRejection | null>(null);
  const [directorySaved, setDirectorySaved] = useState<DirectorySaved | null>(null);
  const [directorySuggestions, setDirectorySuggestions] = useState<string[]>([]);
  const [agentDirectoryNames, setAgentDirectoryNames] = useState<string[]>([]);
  const [externalAssetDirectories, setExternalAssetDirectories] = useState<string[]>([]);
  const [lastSeenVersion, setLastSeenVersion] = useState('');
  const [extensionVersion, setExtensionVersion] = useState('');
  const [watchAllSessions, setWatchAllSessions] = useState(false);
  const [alwaysShowLabels, setAlwaysShowLabels] = useState(false);
  const [ghostHeadlessAgents, setGhostHeadlessAgentsState] = useState(false);
  const [hooksEnabled, setHooksEnabled] = useState(true);
  const [hooksInstalled, setHooksInstalled] = useState<Record<string, boolean>>({});
  const [hooksStatusSeq, setHooksStatusSeq] = useState<Record<string, number>>({});
  const [hooksInfoShown, setHooksInfoShown] = useState(true);
  // FIFO of pending consent asks, at most one per provider (a re-ask replaces that provider's entry in place). The
  // HEAD is what the Intro renders; answering, dismissing, or mooting it advances to the next provider's ask rather
  // than dropping it — the server sends one request per provider on the same handshake.
  const [consentQueue, setConsentQueue] = useState<HooksConsentRequest[]>([]);
  const consentRequest = consentQueue[0] ?? null;
  const [areaMappings, setAreaMappings] = useState<Record<string, string[]>>({});
  const [showAreas, setShowAreas] = useState(false);
  const [agentTokens, setAgentTokens] = useState<Record<string, TokenCounts>>({});
  const [agentNotes, setAgentNotes] = useState<Record<string, string[]>>({});
  const [showTokens, setShowTokens] = useState(false);
  const [bypassPermissions, setBypassPermissions] = useState(false);
  const [showHostDirectories, setShowHostDirectories] = useState(false);
  // Never sent under VS Code, so it stays false there.
  const [officeReadOnly, setOfficeReadOnly] = useState(false);
  const [controlAllowed, setControlAllowed] = useState(true);
  // Terminal control plane (standalone only; the server never sends these in
  // VS Code mode, so terminalAvailable stays false and no terminal UI renders).
  const [terminalAvailable, setTerminalAvailable] = useState(false);
  const [terminalUnavailableReason, setTerminalUnavailableReason] = useState<string | null>(null);
  /** Agent ids with a live PTY, in the order their terminals opened. */
  const [terminalAgentIds, setTerminalAgentIds] = useState<number[]>([]);
  /** Agents that are Teammates (they have a Lead). They get no card. */
  const [teammateIds, setTeammateIds] = useState<ReadonlySet<number>>(new Set());
  const markTeammate = (id: number) =>
    setTeammateIds((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
  const unmarkTeammate = (id: number) =>
    setTeammateIds((prev) => (prev.has(id) ? new Set([...prev].filter((t) => t !== id)) : prev));
  const [cardOrder, setCardOrder] = useState<number[]>([]);
  const cardAgents = useMemo(
    () => cardOrderOf(cardOrder, agents, teammateIds),
    [cardOrder, agents, teammateIds],
  );
  const saveCardOrder = useCallback((order: number[]) => {
    setCardOrder(order);
    transport.send({ type: 'saveCardOrder', order });
  }, []);

  // The renderer keeps its own module-level copy (read every rAF frame), so both
  // sources of truth move together — the persisted value on settingsLoaded and
  // the user's click in Settings.
  const applyGhostHeadlessAgents = useCallback((enabled: boolean) => {
    setGhostHeadlessAgentsState(enabled);
    setRendererGhostHeadlessAgents(enabled);
  }, []);

  // Track whether initial layout has been loaded (ref to avoid re-render)
  const layoutReadyRef = useRef(false);

  // Live background spawn tools per agent (runInBackground agentToolStart, or a
  // lazily-created watched sub). Their sub-characters outlive the parent's turn:
  // agentToolsClear must NOT remove them — despawning and re-creating moved the
  // character to a new tile every turn. Cleared by subagentClear/agentClosed.
  const backgroundParentToolIdsRef = useRef<Record<number, Set<string>>>({});
  const lastActivityRef = useRef(new Map<number, number>());
  const activitySeenRef = useRef(new Map<number, ActivitySeen>());
  const activityAt = useCallback((id: number) => lastActivityRef.current.get(id), []);

  // the office wears the cast
  useEffect(() => startOfficeSync(castStore), []);

  useEffect(() => {
    // Buffer agents from existingAgents until layout is loaded
    let pendingAgents: PendingAgent[] = [];
    // Names and watch-only flags from the last snapshot, applied once each character exists.
    let serverInfo: Record<number, { name?: string; watchOnly?: boolean }> = {};
    const applyServerInfo = () => {
      for (const [id, info] of Object.entries(serverInfo)) {
        const ch = getOfficeState().characters.get(Number(id));
        if (!ch) continue;
        if (info.name) ch.agentName = info.name;
        if (info.watchOnly) ch.watchOnly = true;
      }
    };

    // Accumulate distinct directoryNames seen across agents (never removed during the
    // session): the source for the Areas Directory-mapping dropdown, so a Directory stays
    // editable even after its agents close.
    const noteDirectoryName = (name?: string) => {
      if (!name) return;
      setAgentDirectoryNames((prev) => (prev.includes(name) ? prev : [...prev, name]));
    };

    // Every permission bubble goes through these two, so the board sees it.
    const showPermission = (os: OfficeState, id: number) => {
      os.showPermissionBubble(id);
      setPermissionBubbles((prev) => (prev[id] ? prev : { ...prev, [id]: true }));
    };
    const clearPermission = (os: OfficeState, id: number) => {
      os.clearPermissionBubble(id);
      setPermissionBubbles((prev) => omitKey(prev, id));
    };

    const closeAgent = (os: OfficeState, id: number) => {
      setAgents((prev) => prev.filter((a) => a !== id));
      setSelectedAgent((prev) => (prev === id ? null : prev));
      // Drop the drawer tab too. terminalSessionClosed normally does this, but
      // an agent can be removed without its PTY ever reporting an exit (e.g.
      // stale cleanup), and a tab for a gone agent would attach to nothing.
      setTerminalAgentIds((prev) => prev.filter((a) => a !== id));
      unmarkTeammate(id);
      setAgentTools((prev) => omitKey(prev, id));
      setAgentStatuses((prev) => omitKey(prev, id));
      setAgentAwaitingInput((prev) => omitKey(prev, id));
      setPermissionBubbles((prev) => omitKey(prev, id));
      setAgentSeenActivity((prev) => omitKey(prev, id));
      setReviewStamps((prev) => dropStampsOf(prev, id));
      setReviewRounds((prev) => omitKey(prev, id));
      setToolErrors((prev) => clearToolErrorsOf(prev, id));
      setReplyCards((prev) => prev.filter((c) => c.agentId !== id));
      setSubagentTools((prev) => omitKey(prev, id));
      // Remove all sub-agent characters belonging to this agent
      delete backgroundParentToolIdsRef.current[id];
      os.removeAllSubagents(id);
      setSubagentCharacters((prev) => prev.filter((s) => s.parentAgentId !== id));
      os.removeAgent(id);
      clearAgentContextUsed(id);
    };

    // A dropped socket (a phone's screen going off, a server restart) loses
    // every broadcast sent meanwhile, and none is ever replayed: a missed
    // subagentClear left its sub-agent in the office until a reload. So each
    // reconnect asks for the snapshot again (webviewReady) and takes it as the
    // whole truth: agents it doesn't list are closed, and activity — tools,
    // statuses, sub-agents — is dropped for the replay that follows the
    // snapshot to rebuild. Live sub-agents return on the spot they left.
    let resyncPending = false;
    const resyncFromSnapshot = (os: OfficeState, incoming: number[]) => {
      for (const id of staleAgentIds(os.characters.keys(), incoming)) {
        closeAgent(os, id);
        // A restarted server may hand this id to a new agent: it starts with none of these.
        setAgentTokens((prev) => dropAgentTokens(prev, id));
        setAgentNotes((prev) => dropAgentTokens(prev, id));
      }
      os.detachSubagentsForResync();
      setSubagentCharacters([]);
      setSubagentTools({});
      setAgentTools({});
      setAgentStatuses({});
      setAgentAwaitingInput({});
      setToolErrors({});
      // Cards still pending are resent on connect.
      setReplyCards([]);
      backgroundParentToolIdsRef.current = {};
      for (const id of incoming) {
        os.setAgentTool(id, null);
        os.setAgentActive(id, false);
      }
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const handler = (msg: any) => {
      const os = getOfficeState();
      os.reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
      // CI / e2e diagnostic: record every received transport message on the
      // window-side log. The fixture reads window.__pixelAgentsTestHooks.
      // messageLog and attaches as JSON so CI failures can see the exact
      // sequence of messages the webview actually processed. Gated on the e2e
      // harness flag so this unbounded log never grows in a real session.
      if (isE2E && typeof window !== 'undefined') {
        if (!window.__pixelAgentsTestHooks) window.__pixelAgentsTestHooks = {};
        if (!window.__pixelAgentsTestHooks.messageLog) {
          window.__pixelAgentsTestHooks.messageLog = [];
        }
        window.__pixelAgentsTestHooks.messageLog.push({
          at: Date.now(),
          type: msg.type,
          id: msg.id,
          toolName: msg.toolName,
          status: msg.status,
          toolId: msg.toolId,
          parentToolId: msg.parentToolId,
        });
      }

      // Usage bars (usage/usageStore.ts): the bridge's state and the plan usage.
      const fresh = freshActivity(activitySeenRef.current, msg);
      if (fresh) lastActivityRef.current.set(msg.id, Date.now());
      else if (msg.type === 'agentClosed') lastActivityRef.current.delete(msg.id);

      if (handleUsageMessage(msg)) return;
      // The cast (characters/castMessages.ts): profiles, items, looks, external sprites.
      if (handleCastMessage(msg, os)) return;

      if (msg.type === 'providerCapabilities') {
        setProviderCapabilities({
          readingTools: msg.readingTools,
          subagentToolNames: msg.subagentToolNames,
        });
        return;
      }

      if (msg.type === 'agentBadge') {
        // Before its agent (seat picking reads the team's Areas); ToolOverlay draws it.
        os.setBadge(msg);
        return;
      }

      if (msg.type === 'officeAccess') {
        setOfficeReadOnly(msg.readOnly === true);
        setControlAllowed(msg.readOnly !== true && msg.controlAllowed !== false);
        setChatAllowed(msg.readOnly !== true && msg.chatAllowed === true);
        return;
      }

      if (msg.type === 'terminalAvailability') {
        setTerminalAvailable(msg.available as boolean);
        setTerminalUnavailableReason((msg.reason as string | undefined) ?? null);
        return;
      }

      if (msg.type === 'terminalSessionOpened') {
        // Deduped: webviewReady re-announces every live session so a reloaded
        // client rebuilds its tabs, and that can race a live agentCreated.
        const agentId = msg.agentId as number;
        setTerminalAgentIds((prev) => (prev.includes(agentId) ? prev : [...prev, agentId]));
        return;
      }

      if (msg.type === 'terminalSessionClosed') {
        const agentId = msg.agentId as number;
        setTerminalAgentIds((prev) => prev.filter((id) => id !== agentId));
        return;
      }

      if (msg.type === 'layoutLoaded') {
        // Skip external layout updates while editor has unsaved changes
        if (layoutReadyRef.current && isEditDirty?.()) {
          console.log('[Webview] Skipping external layout update — editor has unsaved changes');
          return;
        }
        const rawLayout = msg.layout as OfficeLayout | null;
        const layout = rawLayout && rawLayout.version === 1 ? migrateLayoutColors(rawLayout) : null;
        if (layout) {
          os.rebuildFromLayout(layout);
          onLayoutLoaded?.(layout);
        } else {
          // Default layout — snapshot whatever OfficeState built
          onLayoutLoaded?.(os.getLayout());
        }
        // Add buffered agents now that layout (and seats) are correct
        for (const p of pendingAgents) restoreAgent(os, p);
        pendingAgents = [];
        applyServerInfo();
        layoutReadyRef.current = true;
        setLayoutReady(true);
        if (msg.wasReset) {
          setLayoutWasReset(true);
        }
        if (os.characters.size > 0) {
          saveAgentSeats(os);
        }
      } else if (msg.type === 'agentCreated') {
        const id = msg.id as number;
        const directoryName = msg.directoryName as string | undefined;
        const isTeammate = msg.isTeammate as boolean | undefined;
        const teammateName = msg.teammateName as string | undefined;
        const teammateParentId = msg.parentAgentId as number | undefined;
        const teamName = msg.teamName as string | undefined;
        setAgents((prev) => (prev.includes(id) ? prev : [...prev, id]));
        // Don't auto-select teammates (keep focus on lead)
        if (!isTeammate) {
          setSelectedAgent(id);
        }
        if (isTeammate && teammateParentId !== undefined) {
          markTeammate(id);
          // Teammate: inherit parent's palette and workspace directoryName (teammate runs
          // in the same workspace as the lead). Name shown via agentName (teamRoleLabel).
          // Seat them at the free seat closest to the lead so the team clusters.
          // The server's look wins (it copied the lead's when the teammate was
          // created); the lead's character here is only a fallback.
          const parentCh = os.characters.get(teammateParentId);
          const palette = (msg.palette as number | undefined) ?? parentCh?.palette;
          const repeat =
            msg.palette !== undefined ? (msg.repeat as number | undefined) : parentCh?.repeat;
          os.addAgent(
            id,
            palette,
            repeat,
            undefined,
            undefined,
            parentCh?.directoryName,
            teammateParentId,
          );
          noteDirectoryName(parentCh?.directoryName);
          // Set team metadata on the character
          const ch = os.characters.get(id);
          if (ch) {
            ch.leadAgentId = teammateParentId;
            ch.teamName = teamName ?? parentCh?.teamName;
            ch.agentName = teammateName;
          }
        } else {
          const palette = msg.palette as number | undefined;
          const repeat = msg.repeat as number | undefined;
          // A resumed conversation asks for the seat its agent sat in.
          const seatId = msg.seatId as string | undefined;
          os.addAgent(id, palette, repeat, seatId, undefined, directoryName);
          noteDirectoryName(directoryName);
          // A name the server gives a non-teammate (a Cursor agent: "Cursor") labels it.
          const named = os.characters.get(id);
          if (named && teammateName) named.agentName = teammateName;
          if (named && msg.hooksOnly === true) named.watchOnly = true;
          if (isHeadlessAgent(msg.isExternal as boolean | undefined)) {
            os.setHeadless(id, true);
          }
        }
        saveAgentSeats(os);
      } else if (msg.type === 'endedAgents') {
        setEndedAgents(msg.entries);
      } else if (msg.type === 'agentHandoff') {
        const to =
          msg.toId ??
          (msg.parentToolId !== undefined
            ? { parentId: msg.id, parentToolId: msg.parentToolId }
            : undefined);
        if (to !== undefined) os.addHandoff(msg.id, to);
      } else if (msg.type === 'reviewVerdict') {
        const stamp = stampOf(msg, os.characters.get(msg.id)?.agentName);
        setReviewStamps((prev) => ({ ...prev, [badgeKey(msg.id, msg.parentToolId)]: stamp }));
      } else if (msg.type === 'agentToolError') {
        const key = badgeKey(msg.id as number, msg.parentToolId as string | undefined);
        setToolErrors((prev) => ({
          ...prev,
          [key]: {
            toolName: msg.toolName as string,
            error: msg.error as string | undefined,
            toolUseId: msg.toolUseId as string | undefined,
          },
        }));
      } else if (msg.type === 'replyPending') {
        setReplyCards((prev) => upsertCard(prev, msg as ReplyPending));
      } else if (msg.type === 'replyResolved') {
        setReplyCards((prev) => prev.filter((c) => c.id !== msg.id));
      } else if (msg.type === 'chatMessage') {
        const m = msg as ChatMessage;
        setChatMessages((prev) => [...prev.filter((c) => c.id !== m.id), m].slice(-50));
      } else if (msg.type === 'schedules') {
        const list = msg as ScheduleList;
        setSchedules(list);
        os.setScheduled(
          list.runs,
          window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false,
        );
      } else if (msg.type === 'debateState') {
        const state = msg as DebateState;
        setDebates(state.debates);
        os.setDebaters(
          debaterIds(state.debates),
          window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false,
        );
      } else if (msg.type === 'reviewRounds') {
        const { id, reviewer, count } = msg;
        setReviewRounds((prev) => {
          const mine = { ...prev[id] };
          if (count > 0) mine[reviewer] = count;
          else delete mine[reviewer];
          return { ...prev, [id]: mine };
        });
      } else if (msg.type === 'agentClosed') {
        closeAgent(os, msg.id as number);
        setAgentTokens((prev) => dropAgentTokens(prev, msg.id as number));
        setAgentNotes((prev) => dropAgentTokens(prev, msg.id as number));
      } else if (msg.type === 'existingAgents') {
        const incoming = msg.agents as number[];
        if (resyncPending) {
          resyncPending = false;
          resyncFromSnapshot(os, incoming);
        }
        const meta = (msg.agentMeta || {}) as Record<number, ExistingAgentMeta>;
        const directoryNames = (msg.directoryNames || {}) as Record<number, string>;
        const externalAgents = (msg.externalAgents || {}) as Record<number, boolean>;
        const agentNames = (msg.agentNames || {}) as Record<number, string>;
        const watchOnly = (msg.watchOnlyAgents || {}) as Record<number, boolean>;
        serverInfo = {};
        for (const id of incoming) {
          if (agentNames[id] || watchOnly[id])
            serverInfo[id] = { name: agentNames[id], watchOnly: watchOnly[id] };
        }
        const headlessAgents: Record<number, boolean> = {};
        for (const id of incoming) {
          noteDirectoryName(directoryNames[id]);
          if (isHeadlessAgent(externalAgents[id])) headlessAgents[id] = true;
        }
        // Order-independent restore: add agents now if the layout (and its seats)
        // is already built, otherwise buffer them for the next layoutLoaded.
        // Depending on layoutLoaded always arriving last stranded restored agents
        // on surfaces that send layout first (issue #334).
        if (
          reconcileExistingAgents(
            os,
            incoming,
            meta,
            directoryNames,
            layoutReadyRef.current,
            pendingAgents,
            headlessAgents,
          )
        ) {
          saveAgentSeats(os);
        }
        applyServerInfo();
        setAgents((prev) => {
          const ids = new Set(prev);
          const merged = [...prev];
          for (const id of incoming) {
            if (!ids.has(id)) {
              merged.push(id);
            }
          }
          return merged.sort((a, b) => a - b);
        });
      } else if (msg.type === 'agentToolStart') {
        const id = msg.id as number;
        const toolId = msg.toolId as string;
        const status = msg.status as string;
        const permissionActive = msg.permissionActive as boolean | undefined;
        markSeenActivity(id);
        if (fresh) os.noteWork(id);
        setToolErrors((prev) => clearToolError(prev, badgeKey(id), toolId));
        setAgentTools((prev) => {
          const list = prev[id] || [];
          if (list.some((t) => t.toolId === toolId)) return prev;
          return {
            ...prev,
            [id]: [
              ...list,
              { toolId, status, done: false, permissionWait: permissionActive || false },
            ],
          };
        });
        const toolName = (msg.toolName as string | undefined) ?? extractToolName(status);
        os.setAgentTool(id, toolName);
        os.setAgentActive(id, true);
        // Don't clear the permission bubble if the hook already confirmed permission is needed
        if (!permissionActive) {
          clearPermission(os, id);
        }
        // Create sub-agent character for Task/Agent tool subtasks.
        // agentToolStart for Task/Agent is always emitted via JSONL (with the stable
        // toolu_* id), never from the hook path — handlePreToolUse skips these tools.
        // runInBackground routing:
        //   - parent HAS teamName: teammate path (onTeammateDetected) creates the
        //     teammate; we skip here so we don't spawn a ghost sub-agent alongside.
        //   - parent has NO teamName: no teammate path exists, so we must still
        //     create the Subtask sub-character or the background task is invisible.
        const runInBackground = msg.runInBackground as boolean | undefined;
        if (runInBackground) {
          const set = (backgroundParentToolIdsRef.current[id] ??= new Set());
          set.add(toolId);
        }
        // Named spawns are Teammates-to-be: a teammate character will represent
        // them, so never create the Subtask ghost the teammate would replace.
        const isTeammateSpawn = msg.isTeammateSpawn as boolean | undefined;
        const parentChar = os.characters.get(id);
        const parentHasTeam = !!parentChar?.teamName;
        if (
          isSubagentToolName(toolName) &&
          !isTeammateSpawn &&
          (!runInBackground || !parentHasTeam)
        ) {
          const label = status.startsWith('Subtask:') ? status.slice('Subtask:'.length).trim() : '';
          const subId = os.addSubagent(id, toolId);
          setSubagentCharacters((prev) => {
            if (prev.some((s) => s.id === subId)) return prev;
            return [...prev, { id: subId, parentAgentId: id, parentToolId: toolId, label }];
          });
        }
      } else if (msg.type === 'agentToolDone') {
        const id = msg.id as number;
        const toolId = msg.toolId as string;
        setAgentTools((prev) => {
          const list = prev[id];
          if (!list) return prev;
          return {
            ...prev,
            [id]: list.map((t) => (t.toolId === toolId ? { ...t, done: true } : t)),
          };
        });
      } else if (msg.type === 'agentToolsClear') {
        const id = msg.id as number;
        const bgSet = backgroundParentToolIdsRef.current[id];
        setAgentTools((prev) => omitKey(prev, id));
        // Keep sub-tool rows of live background spawns: their sub-characters
        // survive the parent's turn end and stay animated by their own activity.
        setSubagentTools((prev) => {
          const agentSubs = prev[id];
          if (!agentSubs) return prev;
          const kept: Record<string, ToolActivity[]> = {};
          for (const [parentToolId, rows] of Object.entries(agentSubs)) {
            if (bgSet?.has(parentToolId)) kept[parentToolId] = rows;
          }
          const next = { ...prev };
          if (Object.keys(kept).length === 0) {
            delete next[id];
          } else {
            next[id] = kept;
          }
          return next;
        });
        // Remove this agent's sub-agent characters, EXCEPT:
        // - team leads with inline teammates: their sub-agents represent real
        //   teammates, removed only by SubagentStop/subagentClear;
        // - live background spawns: removing + re-creating them on every turn
        //   end teleported the character (subagentClear removes them for real).
        const clearCh = os.characters.get(id);
        const hasInlineTeammates =
          clearCh?.teamName && clearCh?.isTeamLead && !clearCh?.teamUsesTmux;
        if (!hasInlineTeammates) {
          const doomed: string[] = [];
          for (const meta of os.subagentMeta.values()) {
            if (meta.parentAgentId === id && !bgSet?.has(meta.parentToolId)) {
              doomed.push(meta.parentToolId);
            }
          }
          for (const parentToolId of doomed) {
            os.removeSubagent(id, parentToolId);
          }
          setSubagentCharacters((prev) =>
            prev.filter((s) => s.parentAgentId !== id || bgSet?.has(s.parentToolId)),
          );
        }
        os.setAgentTool(id, null);
        clearPermission(os, id);
      } else if (msg.type === 'agentSelected') {
        const id = msg.id as number;
        setSelectedAgent(id);
      } else if (msg.type === 'agentStatus') {
        const id = msg.id as number;
        const status = msg.status as string;
        markSeenActivity(id);
        setAgentStatuses((prev) => {
          if (status === 'active') return omitKey(prev, id);
          return { ...prev, [id]: status };
        });
        const awaiting = status === 'waiting' && msg.awaitingInput === true;
        setAgentAwaitingInput((prev) => (awaiting ? { ...prev, [id]: true } : omitKey(prev, id)));
        os.setAgentActive(id, status === 'active');
        // A reviewer's next turn takes its own stamp off the office (the board keeps it).
        // A stamp placed on a lead for its sub-agent is no turn of the lead's.
        if (status === 'active') {
          setReviewStamps((prev) => {
            const s = prev[badgeKey(id)];
            return s?.own && s.until > 0 ? { ...prev, [badgeKey(id)]: { ...s, until: 0 } } : prev;
          });
        }
        if (status === 'waiting') {
          setToolErrors((prev) => clearToolErrorsOf(prev, id)); // the turn ended
          os.showWaitingBubble(id, msg.awaitingInput === true); // replaces a permission bubble
          setPermissionBubbles((prev) => omitKey(prev, id));
          playDoneSound();
        }
      } else if (msg.type === 'agentToolPermission') {
        const id = msg.id as number;
        setAgentTools((prev) => {
          const list = prev[id];
          if (!list) return prev;
          return {
            ...prev,
            [id]: list.map((t) => (t.done ? t : { ...t, permissionWait: true })),
          };
        });
        showPermission(os, id);
        playPermissionSound();
      } else if (msg.type === 'subagentToolPermission') {
        const id = msg.id as number;
        const parentToolId = msg.parentToolId as string;
        // Show permission bubble on the sub-agent character
        const subId = os.getSubagentId(id, parentToolId);
        if (subId !== null) {
          showPermission(os, subId);
        }
      } else if (msg.type === 'agentToolPermissionClear') {
        const id = msg.id as number;
        setAgentTools((prev) => {
          const list = prev[id];
          if (!list) return prev;
          const hasPermission = list.some((t) => t.permissionWait);
          if (!hasPermission) return prev;
          return {
            ...prev,
            [id]: list.map((t) => (t.permissionWait ? { ...t, permissionWait: false } : t)),
          };
        });
        clearPermission(os, id);
        // Also clear permission bubbles on all sub-agent characters of this parent
        for (const [subId, meta] of os.subagentMeta) {
          if (meta.parentAgentId === id) {
            clearPermission(os, subId);
          }
        }
      } else if (msg.type === 'subagentToolStart') {
        const id = msg.id as number;
        const parentToolId = msg.parentToolId as string;
        setToolErrors((prev) =>
          clearToolError(prev, badgeKey(id, parentToolId), msg.toolId as string),
        );
        const toolId = msg.toolId as string;
        const status = msg.status as string;
        setSubagentTools((prev) => {
          const agentSubs = prev[id] || {};
          const list = agentSubs[parentToolId] || [];
          if (list.some((t) => t.toolId === toolId)) return prev;
          return {
            ...prev,
            [id]: { ...agentSubs, [parentToolId]: [...list, { toolId, status, done: false }] },
          };
        });
        // Update sub-agent character's tool and active state. The sub-agent is
        // usually created by an earlier agentToolStart from JSONL using the same
        // (real) parentToolId. When it's missing — a teamed lead's background
        // spawn (the creation gate above suppressed the Subtask) or a reloaded
        // panel that lost it — create it lazily; addSubagent is idempotent.
        let subId = os.getSubagentId(id, parentToolId);
        if (subId === null) {
          subId = os.addSubagent(id, parentToolId);
          const newSubId = subId;
          setSubagentCharacters((prev) => {
            if (prev.some((s) => s.id === newSubId)) return prev;
            return [...prev, { id: newSubId, parentAgentId: id, parentToolId, label: '' }];
          });
          // Only watched background spawns are created lazily -- mark the
          // parent tool as background so agentToolsClear preserves the sub.
          const set = (backgroundParentToolIdsRef.current[id] ??= new Set());
          set.add(parentToolId);
        }
        const subToolName = extractToolName(status);
        os.setAgentTool(subId, subToolName);
        os.setAgentActive(subId, true);
        if (fresh) os.noteWork(subId);
      } else if (msg.type === 'subagentToolDone') {
        const id = msg.id as number;
        const parentToolId = msg.parentToolId as string;
        const toolId = msg.toolId as string;
        setSubagentTools((prev) => {
          const agentSubs = prev[id];
          if (!agentSubs) return prev;
          const list = agentSubs[parentToolId];
          if (!list) return prev;
          return {
            ...prev,
            [id]: {
              ...agentSubs,
              [parentToolId]: list.map((t) => (t.toolId === toolId ? { ...t, done: true } : t)),
            },
          };
        });
      } else if (msg.type === 'subagentClear') {
        const id = msg.id as number;
        const parentToolId = msg.parentToolId as string;
        setToolErrors((prev) => clearToolError(prev, badgeKey(id, parentToolId)));
        const noteKey = badgeKey(id, parentToolId);
        setAgentNotes((prev) =>
          Object.fromEntries(Object.entries(prev).filter(([k]) => k !== noteKey)),
        );
        const clearedSub = os.getSubagentId(id, parentToolId);
        if (clearedSub !== null) setPermissionBubbles((prev) => omitKey(prev, clearedSub));
        os.forgetBadge(id, parentToolId);
        backgroundParentToolIdsRef.current[id]?.delete(parentToolId);
        setSubagentTools((prev) => {
          const agentSubs = prev[id];
          if (!agentSubs || !(parentToolId in agentSubs)) return prev;
          const next = { ...agentSubs };
          delete next[parentToolId];
          if (Object.keys(next).length === 0) {
            const outer = { ...prev };
            delete outer[id];
            return outer;
          }
          return { ...prev, [id]: next };
        });
        // Remove sub-agent character
        os.removeSubagent(id, parentToolId);
        setSubagentCharacters((prev) =>
          prev.filter((s) => !(s.parentAgentId === id && s.parentToolId === parentToolId)),
        );
      } else if (msg.type === 'petSpritesLoaded') {
        const pets = msg.pets;
        if (!Array.isArray(pets)) {
          return;
        }
        const petNames = Array.isArray(msg.petNames) ? (msg.petNames as string[]) : undefined;
        console.log(`[Webview] Received ${pets.length} pet sprites`);
        setPetTemplates(
          pets as Array<{
            walkDown: string[][][];
            idleDown: string[][][];
            walkUp: string[][][];
            idleUp: string[][][];
            walkRight: string[][][];
          }>,
          petNames,
        );
      } else if (msg.type === 'floorTilesLoaded') {
        const sprites = msg.sprites as string[][][];
        console.log(`[Webview] Received ${sprites.length} floor tile patterns`);
        setFloorSprites(sprites);
      } else if (msg.type === 'wallTilesLoaded') {
        const sets = msg.sets as string[][][][];
        console.log(`[Webview] Received ${sets.length} wall tile set(s)`);
        setWallSprites(sets);
      } else if (msg.type === 'carpetTilesLoaded') {
        const sets = msg.sets as string[][][][];
        console.log(`[Webview] Received ${sets.length} carpet variant(s)`);
        setCarpetSprites(sets);
      } else if (msg.type === 'cardOrderLoaded') {
        setCardOrder(msg.order);
      } else if (msg.type === 'areaMappingsLoaded') {
        const mappings = (msg.mappings ?? {}) as Record<string, string[]>;
        setAreaMappings(mappings);
        os.setAreaMappings(mappings);
      } else if (msg.type === 'directoriesLoaded') {
        const directories = msg.directories as Directory[];
        setDirectories(directories);
      } else if (msg.type === 'directorySuggestions') {
        setDirectorySuggestions((msg.paths ?? []) as string[]);
      } else if (msg.type === 'directorySaved') {
        const directory = msg.directory as Directory;
        setDirectorySaved((prev) => ({ directory, seq: (prev?.seq ?? 0) + 1 }));
      } else if (msg.type === 'directoryRejected') {
        setDirectoryRejection((prev) => ({
          path: msg.path as string,
          reason: msg.reason as string,
          seq: (prev?.seq ?? 0) + 1,
        }));
      } else if (msg.type === 'settingsLoaded') {
        const soundOn = msg.soundEnabled as boolean;
        setSoundEnabled(soundOn);
        if (typeof msg.watchAllSessions === 'boolean') {
          setWatchAllSessions(msg.watchAllSessions as boolean);
        }
        if (typeof msg.alwaysShowLabels === 'boolean') {
          setAlwaysShowLabels(msg.alwaysShowLabels as boolean);
        }
        if (typeof msg.ghostHeadlessAgents === 'boolean') {
          applyGhostHeadlessAgents(msg.ghostHeadlessAgents as boolean);
        }
        if (typeof msg.hooksEnabled === 'boolean') {
          setHooksEnabled(msg.hooksEnabled as boolean);
        }
        if (typeof msg.hooksInfoShown === 'boolean') {
          setHooksInfoShown(msg.hooksInfoShown as boolean);
        }
        if (typeof msg.showAreas === 'boolean') {
          setShowAreas(msg.showAreas as boolean);
        }
        setShowTokens(msg.showTokens === true);
        if (typeof msg.bypassPermissions === 'boolean') {
          setBypassPermissions(msg.bypassPermissions as boolean);
        }
        if (typeof msg.showHostDirectories === 'boolean') {
          setShowHostDirectories(msg.showHostDirectories as boolean);
        }
        if (Array.isArray(msg.externalAssetDirectories)) {
          setExternalAssetDirectories(msg.externalAssetDirectories as string[]);
        }
        if (typeof msg.lastSeenVersion === 'string') {
          setLastSeenVersion(msg.lastSeenVersion as string);
        }
        if (typeof msg.extensionVersion === 'string') {
          setExtensionVersion(msg.extensionVersion as string);
        }
      } else if (msg.type === 'bypassPermissionsUpdated') {
        // Another office (or this one) changed the host's posture: every launch
        // uses it, so the Settings toggle must show it.
        if (typeof msg.enabled === 'boolean') {
          setBypassPermissions(msg.enabled);
        }
      } else if (msg.type === 'hooksStatus') {
        if (typeof msg.installed === 'boolean' && typeof msg.providerId === 'string') {
          const providerId = msg.providerId as string;
          const installed = msg.installed as boolean;
          setHooksInstalled((m) => ({ ...m, [providerId]: installed }));
          setHooksStatusSeq((m) => ({ ...m, [providerId]: (m[providerId] ?? 0) + 1 }));
          if (installed) {
            // Moot once THIS provider's hooks are installed — the Settings toggle or another tab granted consent
            // while the dialog was open. Drop it from the queue (head or queued) rather than let a stale approval
            // re-install; another provider's status is not about this ask.
            setConsentQueue((q) => q.filter((r) => r.providerId !== providerId));
          }
        }
      } else if (msg.type === 'hooksConsentRequest') {
        if (
          typeof msg.providerId === 'string' &&
          typeof msg.headline === 'string' &&
          typeof msg.disclosure === 'string'
        ) {
          const request: HooksConsentRequest = {
            type: 'hooksConsentRequest',
            providerId: msg.providerId as string,
            headline: msg.headline as string,
            disclosure: msg.disclosure as string,
          };
          setConsentQueue((q) => {
            const i = q.findIndex((r) => r.providerId === request.providerId);
            if (i === -1) return [...q, request];
            const next = q.slice();
            next[i] = request; // a re-ask carries the freshest copy
            return next;
          });
        }
      } else if (msg.type === 'externalAssetDirectoriesUpdated') {
        if (Array.isArray(msg.dirs)) {
          setExternalAssetDirectories(msg.dirs as string[]);
        }
      } else if (msg.type === 'furnitureAssetsLoaded') {
        try {
          const catalog = msg.catalog as FurnitureAsset[];
          const sprites = msg.sprites as Record<string, string[][]>;
          console.log(`📦 Webview: Loaded ${catalog.length} furniture assets`);
          // Build dynamic catalog immediately so getCatalogEntry() works when layoutLoaded arrives next
          buildDynamicCatalog({ catalog, sprites });
          setLoadedAssets({ catalog, sprites });
        } catch (err) {
          console.error(`❌ Webview: Error processing furnitureAssetsLoaded:`, err);
        }
      } else if (msg.type === 'agentTeamInfo') {
        const id = msg.id as number;
        // Each team-info message is the agent's whole team state: a lead id
        // makes it a Teammate, none makes it a main agent again.
        if (msg.leadAgentId !== undefined) {
          markTeammate(id);
        } else {
          unmarkTeammate(id);
        }
        os.setTeamInfo(
          id,
          msg.teamName as string | undefined,
          msg.agentName as string | undefined,
          msg.isTeamLead as boolean | undefined,
          msg.leadAgentId as number | undefined,
          msg.teamUsesTmux as boolean | undefined,
        );
      } else if (msg.type === 'agentTokens') {
        const id = msg.id as number;
        const parentToolId = msg.parentToolId as string | undefined;
        setAgentTokens((prev) =>
          applyAgentTokens(
            prev,
            badgeKey(id, parentToolId),
            id,
            parentToolId,
            msg.tokens as TokenCounts,
          ),
        );
      } else if (msg.type === 'agentNote') {
        const key = badgeKey(msg.id, msg.parentToolId);
        setAgentNotes((prev) => {
          const notes = pushNote(prev[key], msg.text);
          return notes === prev[key] ? prev : { ...prev, [key]: notes };
        });
      } else if (msg.type === 'agentContextUsage') {
        const id = msg.id as number;
        os.setAgentContext(id, msg.contextTokens as number, msg.maxContextTokens as number);
        setAgentContextUsed(id, msg.contextTokens as number, msg.maxContextTokens as number);
      }
    };
    const unsubscribe = transport.onMessage(handler);
    transport.send({ type: 'webviewReady' });
    // The first connect flushes the webviewReady queued above; every later one
    // is a reconnect and resyncs (see resyncFromSnapshot).
    const unsubscribeReconnect = onReconnect(transport, () => {
      resyncPending = true;
      transport.send({ type: 'webviewReady' });
    });
    return () => {
      unsubscribe();
      unsubscribeReconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [getOfficeState]);

  // Idle sub-agent characters between their turns: when every tracked tool row
  // for a sub is done, stop its typing animation (a later subagentToolStart
  // reactivates it). Watched background sub-agents get a synthesized done for
  // each live tool at their turn end, so they sit idle instead of typing forever.
  useEffect(() => {
    const os = getOfficeState();
    for (const sub of subagentCharacters) {
      const rows = subagentTools[sub.parentAgentId]?.[sub.parentToolId];
      if (rows && rows.length > 0 && rows.every((t) => t.done)) {
        os.setAgentTool(sub.id, null);
        os.setAgentActive(sub.id, false);
      }
    }
  }, [subagentTools, subagentCharacters, getOfficeState]);

  return {
    activityAt,
    agents,
    cardAgents,
    saveCardOrder,
    selectedAgent,
    agentTools,
    agentStatuses,
    agentAwaitingInput,
    permissionBubbles,
    endedAgents,
    reviewStamps,
    reviewRounds,
    debates,
    schedules,
    toolErrors,
    replyCards,
    chatMessages,
    chatAllowed,
    agentSeenActivity,
    subagentTools,
    subagentCharacters,
    layoutReady,
    layoutWasReset,
    loadedAssets,
    directories,
    directoryRejection,
    directorySaved,
    directorySuggestions,
    agentDirectoryNames,
    externalAssetDirectories,
    lastSeenVersion,
    extensionVersion,
    watchAllSessions,
    setWatchAllSessions,
    alwaysShowLabels,
    ghostHeadlessAgents,
    setGhostHeadlessAgents: applyGhostHeadlessAgents,
    hooksEnabled,
    hooksInstalled,
    hooksStatusSeq,
    setHooksEnabled,
    hooksInfoShown,
    consentRequest,
    // Called when a tour ends (answer + Let's Go, the X, Escape) with the providerId that tour was ABOUT, removing
    // that entry so the next provider's ask becomes the head. Keyed by id, not a blind shift: an answered ask's own
    // installed:true moot may already have removed the head, and a shift would then drop the NEXT provider's ask
    // unanswered. An aborted ask returns on the next connect; the queue never re-adds it here.
    dismissConsentRequest: useCallback(
      (providerId: string | null) =>
        setConsentQueue((q) =>
          providerId === null ? q.slice(1) : q.filter((r) => r.providerId !== providerId),
        ),
      [],
    ),
    areaMappings,
    setAreaMappings,
    showAreas,
    setShowAreas,
    agentTokens,
    agentNotes,
    showTokens,
    setShowTokens,
    bypassPermissions,
    setBypassPermissions,
    showHostDirectories,
    setShowHostDirectories,
    officeReadOnly,
    controlAllowed,
    terminalAvailable,
    terminalUnavailableReason,
    terminalAgentIds,
  };
}
