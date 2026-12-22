export interface CommandManifestEntry {
  name: string;
  description: string;
  load: () => Promise<unknown>;
}

const loadConfig = () => import('./config.js');
const loadInit = () => import('./init.js');
const loadFund = () => import('./fund.js');
const loadRead = () => import('./read.js');
const loadDeposit = () => import('./deposit.js');
const loadOrder = () => import('./order.js');
const loadCancel = () => import('./cancel.js');
const loadModify = () => import('./modify.js');
const loadLeverage = () => import('./leverage.js');
const loadRun = () => import('./run.js');
const loadEvents = () => import('./events.js');
const loadLogs = () => import('./logs.js');
const loadRotate = () => import('./rotate.js');
const loadRevoke = () => import('./revoke.js');
const loadAudit = () => import('./audit.js');
const loadSkill = () => import('./skill.js');
const loadMarket = () => import('./market.js');
const loadPaper = () => import('./paper.js');

export const commandManifest: readonly CommandManifestEntry[] = [
  {
    name: 'config',
    description: 'Get, set or validate local configuration',
    load: loadConfig,
  },
  {
    name: 'init',
    description:
      'Register your own agent key and emit resumable master-wallet approvals',
    load: loadInit,
  },
  {
    name: 'fund',
    description: 'Quote funding with address, QR and transparent fees',
    load: loadFund,
  },
  { name: 'status', description: 'Read account status', load: loadRead },
  { name: 'balance', description: 'Read account balance', load: loadRead },
  { name: 'positions', description: 'Read account positions', load: loadRead },
  { name: 'orders', description: 'Read account orders', load: loadRead },
  {
    name: 'deposit',
    description: 'Resume deposit steps or submit a master-wallet signature',
    load: loadDeposit,
  },
  {
    name: 'order',
    description: 'Place limit, IOC market or TP/SL order',
    load: loadOrder,
  },
  {
    name: 'cancel',
    description: 'Cancel by oid/cloid, coin or all',
    load: loadCancel,
  },
  {
    name: 'modify',
    description: 'Modify price/size of single or batch resting orders',
    load: loadModify,
  },
  {
    name: 'leverage',
    description: 'Set market leverage and cross/isolated margin mode',
    load: loadLeverage,
  },
  {
    name: 'run',
    description: 'Start persistent signing runner (foreground or detach)',
    load: loadRun,
  },
  {
    name: 'events',
    description: 'Replay or follow JSON-line runner events',
    load: loadEvents,
  },
  {
    name: 'logs',
    description: 'Read/follow redacted JSON-line runner logs',
    load: loadLogs,
  },
  {
    name: 'rotate',
    description: 'Approve new agent, hot-swap signer, then revoke old agent',
    load: loadRotate,
  },
  {
    name: 'revoke',
    description:
      'Disable local agent and prepare master-signed exchange revocation',
    load: loadRevoke,
  },
  {
    name: 'audit',
    description: 'Verify and query the hash-chained trading audit',
    load: loadAudit,
  },
  {
    name: 'skill',
    description:
      'Install packaged version-matched skill for Claude Code or Codex',
    load: loadSkill,
  },
  {
    name: 'market',
    description:
      'Discover market asset, precision, leverage ceiling and current mid',
    load: loadMarket,
  },
  {
    name: 'paper',
    description: 'Reset or summarize the local paper trading account',
    load: loadPaper,
  },
];

export const globalFlags = [
  '--json',
  '--config',
  '--network',
  '--pretty',
  '--paper',
  '--live',
  '--direct',
] as const;

export const routedCommandNames = new Set([
  'market',
  'status',
  'balance',
  'positions',
  'orders',
  'order',
  'cancel',
  'modify',
  'leverage',
  'rotate',
  'revoke',
]);

const byName = new Map(commandManifest.map((entry) => [entry.name, entry]));
const uniqueLoaders = [
  loadConfig,
  loadInit,
  loadFund,
  loadRead,
  loadDeposit,
  loadOrder,
  loadCancel,
  loadModify,
  loadLeverage,
  loadRun,
  loadEvents,
  loadLogs,
  loadRotate,
  loadRevoke,
  loadAudit,
  loadSkill,
  loadMarket,
  loadPaper,
];

export async function loadCommand(name: string | undefined) {
  const entry = name ? byName.get(name) : undefined;
  if (entry) await entry.load();
}

export async function loadAllCommands() {
  for (const load of uniqueLoaders) await load();
}
