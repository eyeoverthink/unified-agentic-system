// Pure-JS Scoped IPC Preload Bridge (OpenBot window.openbot + window.uas parity).
// Exports createPreloadBridge(invoke, on) testable directly in Node without Electron,
// and attaches window.uas + window.openbot via contextBridge when loaded inside Electron renderer.

export const IPC_NAMESPACES = Object.freeze([
  'app', 'agents', 'providers', 'browser', 'browserView', 'browserDock',
  'computerUse', 'macAutomation', 'terminals', 'backgroundProcesses', 'voice',
  'account', 'skills', 'agentFolders', 'channelFolders', 'agentInstructions',
  'hostedSites', 'github', 'linkAccount', 'nearWallet', 'onePassword',
  'bitwarden', 'passwordManagers', 'vault', 'billing', 'referral', 'license',
  'credits', 'routineFeed', 'events', 'hostedServers', 'localServers',
  'customProviders', 'customAgents', 'acpRegistry', 'providerDetection',
  'marketplaceAgents', 'agentTemplates', 'agentImport', 't3Code',
  'instanceTransfer', 'updater', 'notifications', 'team', 'plugins',
  'marketplace', 'emailLinks', 'memories', 'sharedTables', 'routines',
  'workflows', 'crm', 'email', 'routineResults', 'channelMemories',
  'channelRoutines', 'agentAdmin', 'hostAdmin', 'providerAdmin', 'messaging',
  'mcpServers', 'attachments', 'storage', 'dynamicIsland', 'screenAsk',
  'agentDock',
]);

/**
 * Pure factory wrapping ~65 scoped IPC namespaces around an arbitrary invoke(channel, ...args) function.
 */
export function createPreloadBridge(invoke, on = null) {
  if (typeof invoke !== 'function') {
    throw new Error('createPreloadBridge requires an invoke(channel, ...args) function');
  }
  const sub = (channel, cb) => (typeof on === 'function' ? on(channel, cb) : () => {});
  const call = (ns, method) => (...args) => invoke(`${ns}:${method}`, ...args);

  const bridge = {
    namespaces: [...IPC_NAMESPACES],
    app: {
      status: call('app', 'status'),
      config: call('app', 'config'),
      openDeepLink: call('app', 'openDeepLink'),
      selftest: call('app', 'selftest'),
    },
    agents: {
      list: call('agents', 'list'),
      get: call('agents', 'get'),
      upsert: call('agents', 'upsert'),
      ask: call('agents', 'ask'),
      btw: call('agents', 'btw'),
      evolve: call('agents', 'evolve'),
      presets: call('agents', 'presets'),
      teamPacks: call('agents', 'teamPacks'),
    },
    providers: {
      status: call('providers', 'status'),
      refresh: call('providers', 'refresh'),
      drivers: call('providers', 'drivers'),
      listProfiles: call('providers', 'listProfiles'),
      registerDriver: call('providers', 'registerDriver'),
    },
    browser: {
      tabs: call('browser', 'tabs'),
      open: call('browser', 'open'),
      navigate: call('browser', 'navigate'),
      snapshot: call('browser', 'snapshot'),
      click: call('browser', 'click'),
      type: call('browser', 'type'),
      submitSecret: call('browser', 'submitSecret'),
    },
    browserView: {
      attach: call('browserView', 'attach'),
      detach: call('browserView', 'detach'),
      bounds: call('browserView', 'bounds'),
    },
    browserDock: {
      toggle: call('browserDock', 'toggle'),
      state: call('browserDock', 'state'),
    },
    computerUse: {
      sources: call('computerUse', 'sources'),
      capture: call('computerUse', 'capture'),
      act: call('computerUse', 'act'),
    },
    macAutomation: {
      status: call('macAutomation', 'status'),
    },
    terminals: {
      exec: call('terminals', 'exec'),
      output: call('terminals', 'output'),
      write: call('terminals', 'write'),
      kill: call('terminals', 'kill'),
    },
    backgroundProcesses: {
      list: call('backgroundProcesses', 'list'),
      kill: call('backgroundProcesses', 'kill'),
    },
    voice: {
      asrModels: call('voice', 'asrModels'),
      ttsModels: call('voice', 'ttsModels'),
      synthesize: call('voice', 'synthesize'),
      transcribe: call('voice', 'transcribe'),
    },
    account: { status: call('account', 'status'), token: call('account', 'token') },
    skills: {
      list: call('skills', 'list'),
      crystallize: call('skills', 'crystallize'),
      invoke: call('skills', 'invoke'),
      recordings: call('skills', 'recordings'),
    },
    agentFolders: { list: call('agentFolders', 'list'), read: call('agentFolders', 'read'), write: call('agentFolders', 'write') },
    channelFolders: { list: call('channelFolders', 'list') },
    agentInstructions: { get: call('agentInstructions', 'get'), set: call('agentInstructions', 'set') },
    hostedSites: { list: call('hostedSites', 'list'), publish: call('hostedSites', 'publish'), delete: call('hostedSites', 'delete') },
    github: { status: call('github', 'status'), prReview: call('github', 'prReview') },
    linkAccount: { createSigninLink: call('linkAccount', 'createSigninLink'), redeem: call('linkAccount', 'redeem') },
    nearWallet: { listIntents: call('nearWallet', 'listIntents'), createIntent: call('nearWallet', 'createIntent'), approve: call('nearWallet', 'approve') },
    onePassword: { sync: call('onePassword', 'sync') },
    bitwarden: { sync: call('bitwarden', 'sync') },
    passwordManagers: { list: call('passwordManagers', 'list') },
    vault: {
      list: call('vault', 'list'),
      set: call('vault', 'set'),
      delete: call('vault', 'delete'),
      submitSecret: call('vault', 'submitSecret'),
    },
    billing: { status: call('billing', 'status') },
    referral: { status: call('referral', 'status') },
    license: { info: call('license', 'info') },
    credits: { balance: call('credits', 'balance') },
    routineFeed: { token: call('routineFeed', 'token'), ics: call('routineFeed', 'ics') },
    events: {
      subscribe: (cb) => sub('events:bus', cb),
      tail: call('events', 'tail'),
    },
    hostedServers: { list: call('hostedServers', 'list') },
    localServers: { list: call('localServers', 'list') },
    customProviders: { list: call('customProviders', 'list'), add: call('customProviders', 'add') },
    customAgents: { list: call('customAgents', 'list'), create: call('customAgents', 'create') },
    acpRegistry: { call: call('acpRegistry', 'call') },
    providerDetection: { scan: call('providerDetection', 'scan') },
    marketplaceAgents: { list: call('marketplaceAgents', 'list') },
    agentTemplates: { list: call('agentTemplates', 'list') },
    agentImport: { importWorkspace: call('agentImport', 'importWorkspace') },
    t3Code: { status: call('t3Code', 'status') },
    instanceTransfer: { export: call('instanceTransfer', 'export'), import: call('instanceTransfer', 'import') },
    updater: { status: call('updater', 'status'), check: call('updater', 'check') },
    notifications: { list: call('notifications', 'list') },
    team: {
      board: call('team', 'board'),
      post: call('team', 'post'),
      members: call('team', 'members'),
      worktrees: call('team', 'worktrees'),
    },
    plugins: { list: call('plugins', 'list'), search: call('plugins', 'search') },
    marketplace: { list: call('marketplace', 'list') },
    emailLinks: { dispatch: call('emailLinks', 'dispatch') },
    memories: {
      list: call('memories', 'list'),
      search: call('memories', 'search'),
      write: call('memories', 'write'),
      facts: call('memories', 'facts'),
    },
    sharedTables: {
      listDbs: call('sharedTables', 'listDbs'),
      listTables: call('sharedTables', 'listTables'),
      query: call('sharedTables', 'query'),
      execute: call('sharedTables', 'execute'),
    },
    routines: {
      list: call('routines', 'list'),
      create: call('routines', 'create'),
      run: call('routines', 'run'),
      update: call('routines', 'update'),
    },
    workflows: {
      list: call('workflows', 'list'),
      save: call('workflows', 'save'),
      run: call('workflows', 'run'),
      runs: call('workflows', 'runs'),
    },
    crm: {
      find: call('crm', 'find'),
      customer: call('crm', 'customer'),
      propose: call('crm', 'propose'),
      decide: call('crm', 'decide'),
      payments: call('crm', 'payments'),
    },
    email: {
      mailboxes: call('email', 'mailboxes'),
      find: call('email', 'find'),
      send: call('email', 'send'),
    },
    routineResults: { list: call('routineResults', 'list') },
    channelMemories: { list: call('channelMemories', 'list'), remember: call('channelMemories', 'remember') },
    channelRoutines: { list: call('channelRoutines', 'list') },
    agentAdmin: { approvals: call('agentAdmin', 'approvals'), decide: call('agentAdmin', 'decide') },
    hostAdmin: { policy: call('hostAdmin', 'policy'), ledgerVerify: call('hostAdmin', 'ledgerVerify') },
    providerAdmin: { setLimit: call('providerAdmin', 'setLimit') },
    messaging: {
      places: call('messaging', 'places'),
      post: call('messaging', 'post'),
      history: call('messaging', 'history'),
    },
    mcpServers: {
      list: call('mcpServers', 'list'),
      save: call('mcpServers', 'save'),
      grants: call('mcpServers', 'grants'),
      apps: call('mcpServers', 'apps'),
    },
    attachments: { list: call('attachments', 'list') },
    storage: { stats: call('storage', 'stats') },
    dynamicIsland: { state: call('dynamicIsland', 'state'), toggle: call('dynamicIsland', 'toggle') },
    screenAsk: { capture: call('screenAsk', 'capture'), ask: call('screenAsk', 'ask') },
    agentDock: { state: call('agentDock', 'state') },
  };
  return bridge;
}

// Auto-wire inside Electron renderer preload context without breaking pure-Node imports
if (typeof process !== 'undefined' && process.versions?.electron && process.type === 'renderer') {
  try {
    const { contextBridge, ipcRenderer } = await import('electron');
    const api = createPreloadBridge(
      (ch, ...args) => ipcRenderer.invoke(ch, ...args),
      (ch, cb) => {
        const listener = (_evt, payload) => cb(payload);
        ipcRenderer.on(ch, listener);
        return () => ipcRenderer.removeListener(ch, listener);
      },
    );
    contextBridge.exposeInMainWorld('uas', api);
    contextBridge.exposeInMainWorld('openbot', api);
  } catch { /* ignore outside Electron renderer */ }
}
