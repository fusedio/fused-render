// Fixtures for the Home, side-panel composer, AI Models and Community tests.
//
// - `homeLayout`: Home's widget grid is one server document
//   (`/api/home/layout`, home_layout.json in the run's home) that outlives the
//   browser context. Each test starts from the Builder preset written out in
//   full, and the document is put back afterwards. The server has no delete
//   route, so a run that had no saved layout gets the same Builder preset back,
//   which renders exactly like the client's own default.
// - `offlineModels`: the AI Models page reads this machine's Hugging Face
//   cache (`/api/ai-models`), whose path and contents differ per machine (and
//   the path is a personal one). The page is shown an empty cache instead.
//   Its Usage chart draws a "Before this server started counting" void only in
//   a server's first 15 minutes, so it is shown a server that just started.
// - `offlineCatalog`: Community's catalog is fetched live from the network
//   (`/api/marketplace/catalog`); the page is shown a fixed, empty one.
// - `communityHome`: Home laid out as one 2x2 Community widget of icons, its
//   catalog a fixed list of apps instead of the live network. `homeLayout`
//   puts the layout back.
// - `taskDetails`: the GET /api/tasks fields tasks.list() leaves out.
import { expect } from 'e2e';
import { test as base } from './explorer-helpers.ts';
import { FUSED_HEADERS } from './fixtures.ts';

export { explorerPath, PROJECT, tabFrame } from './explorer-helpers.ts';

export const HOME_FRAME = 'iframe[title="Home"]';
export const TASKS_FRAME = 'iframe[title="Tasks"]';
export const AI_MODELS_FRAME = 'iframe[title="AI Models"]';
export const COMMUNITY_FRAME = 'iframe[title="Community"]';

type Widget = { id: string; source: string; size: string; format: string; x: number; y: number };
export type HomeLayout = { version: number; widgets: Widget[] };

/** frontend/src/shell/home/layout.ts DEFAULT_LAYOUT (the Builder preset). */
const BUILDER_LAYOUT: HomeLayout = {
  version: 5,
  widgets: [
    { id: 'default-search', source: 'search', size: '4x1', format: 'bar', x: 0, y: 0 },
    { id: 'default-build', source: 'build', size: '2x1', format: 'bar', x: 0, y: 1 },
    { id: 'default-bots', source: 'bots', size: '2x2', format: 'list', x: 4, y: 1 },
    { id: 'default-apps', source: 'apps', size: '2x2', format: 'icons', x: 0, y: 5 },
    { id: 'default-tasks', source: 'tasks', size: '2x2', format: 'list', x: 4, y: 5 },
  ],
};

export type HomeLayoutApi = {
  /** The saved layout, or null when none is saved. */
  read(): Promise<HomeLayout | null>;
};

/** A task as GET /api/tasks returns it, with the fields TaskRow leaves out. */
export type TaskDetail = {
  title: string;
  status: string;
  model: string;
  effort: string;
  target: string;
  /** Unix seconds of the next scheduled run; 0 when none. */
  next_run: number;
};

async function readLayout(baseUrl: string): Promise<HomeLayout | null> {
  const res = await fetch(new URL('/api/home/layout', baseUrl));
  expect(res.status).toBe(200);
  const body = (await res.json()) as { exists: boolean; layout: HomeLayout | null };
  return body.exists ? body.layout : null;
}

async function writeLayout(baseUrl: string, layout: HomeLayout): Promise<void> {
  const res = await fetch(new URL('/api/home/layout', baseUrl), {
    method: 'PUT',
    headers: FUSED_HEADERS,
    body: JSON.stringify(layout),
  });
  expect(res.status).toBe(200);
}

/** No model in the Hugging Face cache, at a path that is the same everywhere. */
const EMPTY_MODEL_CACHE = {
  cacheDir: '/tmp/fused-render-e2e-hf/hub',
  hfHome: '/tmp/fused-render-e2e-hf',
  exists: false,
  totalSize: 0,
  repos: [],
};

/** A catalog with no apps, as GET /api/marketplace/catalog shapes it. */
const EMPTY_CATALOG = {
  status: 'ok',
  source: 'udf-api',
  api: 'https://udf.ai/fc_public/fused_app_marketplace',
  index: 'fusedio/fused-apps-index',
  catalog_version: 'e2e0000',
  generated_at: '2026-01-15T12:00:00Z',
  // Set per request: the footer then always reads "updated just now".
  fetched_at: '',
  stale: false,
  warning: null,
  categories: [],
  collections: [],
  apps: [],
};

/** A catalog app as GET /api/marketplace/catalog lists it: "Acme App <n>", ranked by install count. */
function catalogApp(n: number) {
  return {
    slug: `acme-app-${n}`,
    name: `Acme App ${n}`,
    description: '',
    author: { name: 'Acme', github: 'acme' },
    tags: [],
    category: 'tools',
    version: '1.0.0',
    requires_python: false,
    min_fused_render: null,
    ai_capabilities: [],
    ai_models: [],
    ai_model_param: null,
    icon_url: null,
    preview_url: null,
    size_bytes: 1,
    file_count: 1,
    release_id: 'r1',
    commit: 'c1',
    published_at: null,
    updated_at: null,
    source_url: null,
    featured: false,
    installed: null,
    update_available: false,
    compatible: true,
    install_count: 1000 - n,
  };
}

export const test = base.extend<{
  homeLayout: HomeLayoutApi;
  offlineModels: void;
  offlineCatalog: void;
  /** Home shows one 2x2 Community widget of icons, its catalog `apps` apps named "Acme App <n>". */
  communityHome: (apps: number) => Promise<void>;
  taskDetails: () => Promise<TaskDetail[]>;
}>({
  homeLayout: async ({ app }, use) => {
    const original = await readLayout(app.baseUrl);
    let written = false;
    try {
      await writeLayout(app.baseUrl, BUILDER_LAYOUT);
      written = true;
      await use({ read: () => readLayout(app.baseUrl) });
    } finally {
      if (written) await writeLayout(app.baseUrl, original ?? BUILDER_LAYOUT);
    }
  },

  offlineModels: async ({ browser }, use) => {
    await browser.route({ method: 'GET', url: /\/api\/ai-models(\?.*)?$/ }, async (route) => {
      await route.fulfill({ json: EMPTY_MODEL_CACHE });
    });
    await browser.route({ method: 'GET', url: /\/api\/ai\/metrics(\?.*)?$/ }, async (route) => {
      const upstream = await route.fetch();
      const body = (await upstream.json()) as { now: number; buckets: unknown[] };
      await route.fulfill({ json: { ...body, since: body.now, buckets: [] } });
    });
    await use();
  },

  offlineCatalog: async ({ browser }, use) => {
    await browser.route({ method: 'GET', url: /\/api\/marketplace\/catalog(\?.*)?$/ }, async (route) => {
      await route.fulfill({ json: { ...EMPTY_CATALOG, fetched_at: new Date().toISOString() } });
    });
    await use();
  },

  communityHome: async ({ app, browser, homeLayout }, use) => {
    void homeLayout; // puts back the layout this writes over
    await use(async (count) => {
      await writeLayout(app.baseUrl, {
        version: 5,
        widgets: [{ id: 'community', source: 'marketplace', size: '2x2', format: 'icons', x: 0, y: 0 }],
      });
      const apps = Array.from({ length: count }, (_, i) => catalogApp(i + 1));
      await browser.route({ method: 'GET', url: /\/api\/marketplace\/catalog(\?.*)?$/ }, async (route) => {
        await route.fulfill({ json: { ...EMPTY_CATALOG, fetched_at: new Date().toISOString(), apps } });
      });
    });
  },

  taskDetails: async ({ app }, use) => {
    await use(async () => {
      const res = await fetch(new URL('/api/tasks', app.baseUrl));
      expect(res.status).toBe(200);
      return ((await res.json()) as { tasks: TaskDetail[] }).tasks;
    });
  },
});
