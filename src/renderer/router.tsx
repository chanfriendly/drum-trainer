/**
 * Routes.
 *
 * MEMORY history, not hash or browser history. In a packaged app the renderer is
 * loaded from `file://`, which has no server to resolve paths — but more to the
 * point, there is no URL bar, so a URL is pure overhead. Memory history keeps
 * navigation entirely in-process. (An earlier draft of the docs said "hash
 * history"; memory is strictly simpler and is what the Glaze build used too.)
 */

import { QueryClient } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
} from "@tanstack/react-router";

import { DIFFICULTY_ORDER } from "../shared/difficulty.js";
import type { Difficulty } from "../shared/types.js";
import { RootView } from "./views/root-view.js";
import { LibraryView } from "./views/library-view.js";
import { SyncView } from "./views/sync-view.js";
import { GameplayView } from "./views/gameplay-view.js";
import { PracticeView } from "./views/practice-view.js";
import { SettingsView } from "./views/settings-view.js";
import { ResultsView } from "./views/results-view.js";
import { CalibrationView } from "./views/calibration-view.js";

const rootRoute = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: RootView,
  notFoundComponent: () => (
    <div className="flex h-full items-center justify-center text-sm text-text-muted">
      Route not found
    </div>
  ),
});

const asDifficulty = (value: unknown): Difficulty =>
  DIFFICULTY_ORDER.includes(value as Difficulty) ? (value as Difficulty) : "Expert";

const libraryRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: LibraryView });

const gameplayRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/gameplay/$songId",
  component: GameplayView,
  // Difficulty rides the route rather than settings so that a run is pinned to
  // the tier it was launched at: changing the preference mid-song can't then
  // rescore the half already played (same reason gameplay snapshots settings).
  validateSearch: (search: Record<string, unknown>): { difficulty: Difficulty } => ({
    difficulty: asDifficulty(search.difficulty),
  }),
});

const practiceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/practice/$songId",
  component: PracticeView,
  // `from` and `to` (seconds in the recording) open it on one passage. Without them it
  // opens on the one that went worst.
  validateSearch: (
    search: Record<string, unknown>,
  ): { difficulty: Difficulty; from?: number; to?: number } => ({
    difficulty: asDifficulty(search.difficulty),
    ...(typeof search.from === "number" &&
      typeof search.to === "number" && { from: search.from, to: search.to }),
  }),
});

const resultsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/results/$songId",
  component: ResultsView,
});

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  component: SettingsView,
});

const calibrationRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/calibration",
  component: CalibrationView,
});

const syncRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/sync/$songId",
  component: SyncView,
});

const routeTree = rootRoute.addChildren([
  libraryRoute,
  gameplayRoute,
  practiceRoute,
  resultsRoute,
  settingsRoute,
  calibrationRoute,
  syncRoute,
]);

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Local IPC, not a network: refetching on window focus buys nothing and
      // would re-read the library every time the player alt-tabs back.
      refetchOnWindowFocus: false,
      retry: false,
    },
  },
});

export const router = createRouter({
  routeTree,
  history: createMemoryHistory(),
  context: { queryClient },
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
