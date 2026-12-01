import {
  type CatalogRow,
  type RelationshipTree,
  StatsRange,
  type BotSettings,
  type MergedStatsRecord,
  type QueueSettings,
  type StatsApiResponse,
  type DashboardStats,
  type DashboardStatsApiResponse,
  type CheckpointType,
  type SystemSettings,
  type RelationshipLane,
  type RelationshipPageResponse,
  RELATIONSHIP_LANES,
} from "$lib/types";
import type { TimePickerState } from "../time-picker/time-picker.state.svelte";
import type { BotStatus } from "./bot-status.constants";
import { evaluateBotStatus } from "./bot-status.utils";

type GlobalFetch = typeof globalThis.fetch;

const STALE_TIME = 1000 * 30; // 30 seconds
const RETRY_DELAY_MS = 500;

function catalogRowFromQueue(q: QueueSettings): CatalogRow | null {
  const event = q.event;
  if (!event || /\/_archive$|\/_snapshot$/.test(event)) return null;
  const id = /^queue:/.test(event) ? event : `queue:${event}`;
  const tagVal = q.other?.tags;
  const tags =
    tagVal == null || tagVal === "" ? undefined : String(tagVal);
  return {
    kind: "queue",
    id,
    name: q.name || event.replace(/^queue:/, ""),
    tags,
    archived: q.archived,
    health: {},
    errorCount: 0,
    lambdaName: undefined,
  };
}

function catalogRowFromSystem(s: SystemSettings): CatalogRow {
  const raw = s.id.replace(/^system:/, "");
  const id = /^system:/.test(s.id) ? s.id : `system:${s.id}`;
  return {
    kind: "system",
    id,
    name: s.label || raw,
    tags: undefined,
    archived: s.archived,
    health: {},
    errorCount: 0,
    lambdaName: undefined,
  };
}

/**
 * One catalog row for a bot. Sibling of `catalogRowFromQueue` / `catalogRowFromSystem`,
 * exported so the column-value rules can be pinned by unit test.
 */
export function catalogRowFromBot(b: BotSettings): CatalogRow {
  return {
    kind: "bot",
    id: b.id,
    name: b.name ?? b.lambdaName,
    tags: b.tags,
    archived: b.archived,
    // Lag describes the viewed window; Errors is the persisted cron counter that drives
    // rogue. leo-cron stops scheduling a rogue bot, so a window-derived count reads 0 for
    // exactly the bots this column exists to surface.
    health: {
      ...b.health,
      source_lag: (b as any).computedSourceLag || b.health?.source_lag,
      write_lag: (b as any).computedWriteLag || b.health?.write_lag,
    },
    errorCount: b.errorCount,
    lambdaName: b.lambdaName,
    status: b.status,
    isAlarmed: b.isAlarmed,
  };
}

export class BotState {
  #fetch: GlobalFetch;
  #loading = $state(true);
  #botSettings = $state<BotSettings[]>([]);
  #queueRows = $state<QueueSettings[]>([]);
  #systemRows = $state<SystemSettings[]>([]);
  #relationShipTree = $state<RelationshipTree | null>(null);
  #stats = $state<MergedStatsRecord[]>([]);
  #visibleIds = $state<string[]>([]);
  #fetchedStats: Map<string, number>;
  #selectedBotId = $state<string | null>(null);
  #staleTime: number;
  #settingsFetchedAt: number = 0;
  #refreshOnTime = $derived.by(() => {
    if(!this.#timePickerState?.endTime) {
      //Real time mode
      return true;
    }

    const now = Date.now();
    const endTime = this.#timePickerState.endTime;

    if(endTime < now) {
      // console.log('endTIme is in the past disabling automatic refresh');
      return false;
    }

    return true;
  });
  #timePickerState: TimePickerState | null = null;

  /** Home table: bots + queues + systems. Built once when data loads, not on every reactive update. */
  #catalogRows = $state<CatalogRow[]>([]);

  get catalogRows() {
    return this.#catalogRows;
  }

  private rebuildCatalog() {
    const rows: CatalogRow[] = [];
    for (const b of this.#botSettings) {
      rows.push(catalogRowFromBot(b));
    }
    for (const q of this.#queueRows) {
      const r = catalogRowFromQueue(q);
      if (r) rows.push(r);
    }
    for (const s of this.#systemRows) {
      rows.push(catalogRowFromSystem(s));
    }
    this.#catalogRows = rows;
  }

  constructor(fetch: GlobalFetch, staleTime: number = 1000 * 30) {
    this.#fetch = fetch;
    this.#fetchedStats = new Map();
    this.#staleTime = staleTime;
  }

  setTimePickerState(timePickerState: TimePickerState) {
    this.#timePickerState = timePickerState;
  }

  get stats() {
    return this.#stats;
  }

  get loading() {
    return this.#loading;
  }

  get botSettings() {
    return this.#botSettings;
  }

  /** Non-archived bots with active SLA / lag / error alarms (after stats merge). */
  get alarmedBotCount(): number {
    return this.#botSettings.filter((b) => !b.archived && Boolean(b.isAlarmed)).length;
  }
  get relationShipTree() {
    return this.#relationShipTree!;
  }

  get visibleIds() {
    return this.#visibleIds;
  }

  /**
   * The instant lag is measured against: the end of the viewed window, or now in live mode.
   * Legacy botmon calls this `compare_timestamp` — using wall clock on a historical window
   * would inflate every lag by however long ago that window was.
   */
  get compareTimestamp(): number {
    const end = this.#timePickerState?.endTime;
    const now = Date.now();
    if (!end) return now;
    return end < now ? end : now;
  }

  get staleTime() {
    return this.#staleTime;
  }

  get refreshOnTime() {
    return this.#refreshOnTime;
  }

  set selectedBotId(id: string) {
    if (this.#selectedBotId === id) return;
    this.#selectedBotId = id;
    this.buildRelationShipTree();
  }

  set visibleIds(ids: string[]) {
    this.#visibleIds = ids;
  }


  set relationShipTree(tree: RelationshipTree) {
    this.#relationShipTree = tree;
  }

  getCurrentRange() {
    // if(this.#timePickerState?.range) {
      return this.#timePickerState?.range;
    // }
  }


  async fetchBotStats() {

    const now = Date.now();
    const staleIds = new Set<string>();

    this.visibleIds.forEach((id) => {
      if(!this.#fetchedStats.has(id) || now - this.#fetchedStats.get(id)! > this.#staleTime) {
        staleIds.add(id);
      }
    });

    // Filter the id's we are fetching to only include 'stale' nodes
    if (staleIds.size > 0) {
      const res = await this.#fetch("/api/workflow/stats", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(this.#timePickerState?.createStatsQueryRequest(Array.from(staleIds)))
      });

      if (!res.ok) {
        // Leave the ids unmarked so the next poll retries them.
        console.error('Failed to fetch bot stats:', res.status, res.statusText);
        return;
      }

      const data = (await res.json()) as StatsApiResponse;
      if (!data || !Array.isArray(data.stats)) {
        console.warn('Invalid bot stats response:', data);
        return;
      }

      staleIds.forEach((id) => {
        this.#fetchedStats.set(id, now);
      });

      // Merge the data in
      this.mergeStatsIntoState(data.stats);
    }
  }

  async fetchDashboardStats(id: string): Promise<DashboardStats> {
    const res = await this.#fetch("/api/dashboard/details", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        id,
        range: this.#timePickerState?.range || StatsRange.Minute15,
        timestamp: this.#timePickerState?.endTime || Date.now(),
        // sourceId: sourceId
      })
    });

    if (!res.ok) {
      throw new Error('Failed to fetch dashboard stats');
    }

    const data = (await res.json()) as DashboardStatsApiResponse;
    return data.dashStats;
  }

  async fetchBotSettings(force = false) {
    // Skip if data is still fresh (same staleness window as stats)
    if (!force && this.#settingsFetchedAt > 0 && Date.now() - this.#settingsFetchedAt < this.#staleTime) {
      return;
    }

    try {
      const results = await Promise.all(RELATIONSHIP_LANES.map((lane) => this.#fetchLane(lane)));

      const bots = new Map<string, BotSettings>();
      const queues: QueueSettings[] = [];
      const systems: SystemSettings[] = [];
      RELATIONSHIP_LANES.forEach((lane, i) => {
        if (lane.table === 'bots') {
          for (const bot of results[i] as BotSettings[]) bots.set(bot.id, bot);
        } else if (lane.table === 'queues') {
          queues.push(...(results[i] as QueueSettings[]));
        } else {
          systems.push(...(results[i] as SystemSettings[]));
        }
      });

      this.#botSettings = [...bots.values()];
      this.#queueRows = queues;
      this.#systemRows = systems;
      this.evaluateBotStatuses();
      this.rebuildCatalog();
      this.#settingsFetchedAt = Date.now();
    } catch (error) {
      console.error('Failed to fetch bot settings:', error);
    } finally {
      this.#loading = false;
    }
  }

  async #fetchLane(lane: RelationshipLane): Promise<unknown[]> {
    const items: unknown[] = [];
    let cursor: string | null = null;
    do {
      const page: RelationshipPageResponse<unknown> = await this.#fetchPage(lane, cursor);
      items.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor !== null);
    return items;
  }

  async #fetchPage(lane: RelationshipLane, cursor: string | null): Promise<RelationshipPageResponse<unknown>> {
    const params = new URLSearchParams({
      table: lane.table,
      segment: String(lane.segment),
      totalSegments: String(lane.totalSegments),
    });
    if (cursor) params.set('cursor', cursor);
    const url = `/api/workflow/relationships/page?${params}`;

    for (let attempt = 0; ; attempt++) {
      let failure: unknown;
      let retryable = true;
      try {
        const res = await this.#fetch(url);
        if (res.ok) {
          const data = (await res.json()) as RelationshipPageResponse<unknown>;
          if (!data || !Array.isArray(data.items)) {
            throw new Error(`invalid relationships page for ${lane.table}`);
          }
          return { items: data.items, nextCursor: data.nextCursor ?? null };
        }
        failure = res.status;
        retryable = res.status >= 500;
      } catch (error) {
        failure = error;
      }
      if (!retryable || attempt > 0) throw failure;
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    }
  }

  mergeStatsIntoState(stats: MergedStatsRecord[]) {
    for (const stat of stats) {
        const existingId = this.#stats.findIndex((s) => s.id === stat.id);
        if (existingId !== -1) {
          this.#stats[existingId] = stat;
        } else {
          this.#stats.push(stat);
        }
    }
    
    // Calculate bot statuses after merging stats
    this.evaluateBotStatuses();
  }
  
  buildRelationShipTree() {
      // First, create a flat map of all nodes and their direct relationships
      const flatTree: Record<string, {
          id: string,
          name?: string,
          paused?: boolean,
          rogue?: boolean,
          alarmed?: boolean,
          status?: string,
          isAlarmed?: boolean,
          alarms?: any,
          archived?: boolean,
          children: string[],
          parents: string[]
      }> = {};
  
      // Initialize all nodes
      this.#botSettings.forEach((bot) => {
          if(!bot.archived && !flatTree[bot.id]) {
              flatTree[bot.id] = {
                  id: bot.id,
                  name: bot.name,
                  paused: bot.paused,
                  rogue: bot.rogue,
                  alarmed: bot.alarmed,
                  status: bot.status,
                  isAlarmed: bot.isAlarmed,
                  alarms: bot.alarms,
                  archived: bot.archived,
                  children: [],
                  parents: []
              };
          } 
  
          if (bot.checkpoints) {
              ["read", "write"].forEach( type => {
                  const checkpointType = type as CheckpointType;
                  if (!bot.checkpoints![checkpointType]) {
                      return
                  };
                  Object.keys(bot.checkpoints![checkpointType]).forEach((queueId) => {
                      if (!flatTree[queueId] && !(queueId.match(/\/_archive$/g) || queueId.match(/\/_snapshot$/g))) {
                      flatTree[queueId] = {
                              id: queueId,
                              children: [],
                              parents: [],
                          };
                      }
                  });
              })
          }
      });
  
      // Establish the direct relationships in the flat tree
      this.#botSettings.forEach((bot) => {
          if (bot.archived) return;
          // Bot reads from queue -> queue is parent of bot
          if(bot.checkpoints?.read) {
              Object.keys(bot.checkpoints.read).forEach((queueId) => {
                 if(flatTree[queueId]) {
                     if(!flatTree[bot.id].parents.includes(queueId)) {
                         flatTree[bot.id].parents.push(queueId);
                     }
                     if(!flatTree[queueId].children.includes(bot.id)) {
                         flatTree[queueId].children.push(bot.id);
                     }

                 }
              });
          }
  
          // Bot writes to queue -> queue is child of bot
          if (bot.checkpoints?.write) {
              Object.keys(bot.checkpoints.write).forEach((queueId) => {
                if(flatTree[queueId]) {
                    if(!flatTree[bot.id].children.includes(queueId)) {
                        flatTree[bot.id].children.push(queueId);
                    }
                    if(!flatTree[queueId].parents.includes(bot.id)) {
                        flatTree[queueId].parents.push(bot.id);
                    }
                }
              });
          }
      });
  
      function buildHierarchicalTree(nodeId: string, direction: "both" | "ancestors" | "descendants", visited: Set<string> = new Set()): RelationshipTree {
          // Prevent infinite recursion due to cycles
          if (visited.has(nodeId)) {
              return {
                  id: nodeId,
                  children: [],
                  parents: []
              };
          }
          
          // Mark this node as visited
          visited.add(nodeId);
          
          // Get the node from the flat tree
          const node = flatTree[nodeId];
          if (!node) {
              return {
                  id: nodeId,
                  children: [],
                  parents: []
              };
          }
          
          // Create the hierarchical node
          const hierarchicalNode: RelationshipTree = {
              id: node.id,
              name: node.name,
              paused: node.paused,
              alarmed: node.alarmed,
              rogue: node.rogue,
              archived: node.archived,
              status: node.status as BotStatus,
              isAlarmed: node.isAlarmed,
              alarms: node.alarms,
              children: [],
              parents: []
          };
          
          // Recursively build children
          if(direction == "both" || direction == "descendants") {
              node.children.forEach(childId => {
                  // Create a new visited set for each branch to allow nodes to appear in multiple places
                  const newVisited = new Set(visited);
                  hierarchicalNode.children.push(buildHierarchicalTree(childId,  "descendants", newVisited));
              });
  
          }
  
          if (direction == "both" || direction == "ancestors") {
              // Recursively build parents
              node.parents.forEach(parentId => {
                  // Create a new visited set for each branch to allow nodes to appear in multiple places
                  const newVisited = new Set(visited);
                  hierarchicalNode.parents.push(buildHierarchicalTree(parentId,  "ancestors", newVisited));
              });
          }
          
          return hierarchicalNode;
      }
  
      this.#relationShipTree = buildHierarchicalTree(this.#selectedBotId!, "both");
  }

  clearStatsCache() {
    this.#fetchedStats = new Map();
  }

  private evaluateBotStatuses() {
    // Build a stats lookup map to avoid O(n²) find() per bot.
    // Stats IDs have a "bot:" prefix from the stats table, but bot.id from
    // the cron table does not. Index both forms so the lookup always works.
    const statsMap = new Map<string, MergedStatsRecord>();
    for (const s of this.#stats) {
      statsMap.set(s.id, s);
      statsMap.set(s.id.replace(/^bot:/, ''), s);
    }

    for (const bot of this.#botSettings) {
      const botStats = statsMap.get(bot.id);
      const statusEvaluation = evaluateBotStatus(bot, botStats, bot.health);
      bot.status = statusEvaluation.status;
      bot.isAlarmed = statusEvaluation.isAlarmed;
      bot.alarms = statusEvaluation.alarms;
      bot.rogue = statusEvaluation.rogue;
      bot.alarmed = statusEvaluation.isAlarmed;
      // Never assign the window error count onto `bot.errorCount`: a stats-only refresh
      // re-runs this without re-fetching settings, which would corrupt the rogue counter.
      (bot as any).computedSourceLag = statusEvaluation.sourceLag;
      (bot as any).computedWriteLag = statusEvaluation.writeLag;
    }

    // Rebuild catalog so the home table picks up updated status/lag/error values
    this.rebuildCatalog();

    // The relationship tree snapshots status/rogue by value when built — rebuild it so a
    // status change (e.g. a bot going rogue) shows up without re-selecting the bot.
    if (this.#selectedBotId) {
      this.buildRelationShipTree();
    }
  }
  
}
