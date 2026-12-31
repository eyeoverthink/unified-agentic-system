// Composition root: builds one Sovereign Unified Agentic System (Agency) from configuration
// and wires all M1–M5 subsystems, tool registries, and lifecycle hooks cleanly.
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './core/config.js';
import { Store } from './storage/db.js';
import { Keyring } from './core/identity.js';
import { Ledger } from './core/ledger.js';
import { Bus } from './core/bus.js';
import { PolicyEngine } from './core/policy.js';
import { Updater } from './core/updater.js';
import { runSandboxedJs } from './core/sandbox-js.js';
import { newId, nowIso, errorMessage, truncate, sha256 } from './core/util.js';
import { Tracer } from './telemetry/tracer.js';
import { Bench } from './telemetry/bench.js';
import { AttributionTracker } from './telemetry/attribution.js';
import { Membrane, detect } from './guard/membrane.js';
import { Approvals } from './guard/approvals.js';
import { Vault } from './guard/vault.js';
import { SafetyFloors } from './guard/safety-floors.js';
import { Watchdog } from './guard/sentinel.js';
import { Memory } from './memory/memory.js';
import { KnowledgeFacts } from './memory/knowledge-facts.js';
import { Dreamer } from './dream/dreamer.js';
import { Continuity } from './continuity/continuity.js';

// M2: LLM, Voice, Agents, Evolve
import { EdgeHub } from './llm/edge.js';
import { ModelRouter } from './llm/router.js';
import { LayaRouter } from './llm/laya-router.js';
import { SileroVad } from './voice/vad.js';
import { AsrEngine } from './voice/asr.js';
import { TtsEngine } from './voice/tts.js';
import { DictationPipeline } from './voice/dictation.js';
import { AgentRegistry } from './agents/registry.js';
import { BotProfiles } from './agents/profiles.js';
import { ConfigImporters } from './agents/importers.js';
import { AgentRuntime, registerTools as registerM2Tools } from './agents/runtime.js';
import { Forge } from './agents/forge.js';
import { Crystallizer, relevance } from './evolve/crystallizer.js';
import { Evolution } from './evolve/evolution.js';
import { Examiner } from './evolve/examiner.js';
import { programVoice } from './evolve/program-voice.js';
import { SkillFoundry } from './evolve/skill-foundry.js';

// M3: Orchestration, Swarm, Workflows, Automation
import { Verifier } from './orchestrator/verifier.js';
import { Auditor } from './orchestrator/auditor.js';
import { AutoFix } from './orchestrator/autofix.js';
import { FlightSchool } from './orchestrator/flight-school.js';
import { LogicChain } from './orchestrator/logic-chain.js';
import { Consensus } from './orchestrator/consensus.js';
import { kuramotoConsensus } from './orchestrator/kuramoto.js';
import { MissionEngine } from './orchestrator/missions.js';
import { GoalMonitor } from './orchestrator/goals.js';
import { ParallelScenarios } from './orchestrator/parallel-scenarios.js';
import { SwarmBoard } from './swarm/board.js';
import { Narrator } from './swarm/narrator.js';
import { WorktreeCoordinator } from './swarm/worktree-coordinator.js';
import { WorkflowEngine, SEED_WORKFLOWS, registerTools as registerWorkflowTools } from './workflows/engine.js';
import { TriggerManager } from './workflows/triggers.js';
import { RoutineScheduler, registerTools as registerSchedulerTools } from './automation/scheduler.js';
import { AutomationDiscovery } from './automation/discovery.js';
import * as sidecar from './automation/sidecar.js';
import * as ical from './automation/ical.js';

// M4: Tools, Sandbox, Browser/CUA, Dev Mode, Protocols, MCP Apps
import { ToolRegistry } from './tools/registry.js';
import { registerBuiltinTools } from './tools/builtin.js';
import { AgentDbSandbox } from './tools/agent-db-sandbox.js';
import { SandboxRuntime } from './sandbox/runtime.js';
import { BrowserIdentity } from './sandbox/browser-identity.js';
import { BrowserCdp, BrowserPreviewProxy } from './sandbox/browser-cdp.js';
import { ComputerUse } from './sandbox/computer-use.js';
import { RemoteDesktop } from './sandbox/remote-desktop.js';
import { VisualOperator } from './skydive/visual-operator.js';
import { DesktopBridge } from './skydive/desktop-bridge.js';
import { registerSkydiveTools } from './skydive/tools.js';
import { AbsorbEngine } from './absorb/engine.js';
import { WebviewEngine } from './webview/engine.js';
import { RecordingEngine } from './recording/engine.js';
import { registerRecordingTools } from './recording/tools.js';
import { registerWebviewTools } from './webview/tools.js';
import { registerAbsorbTools } from './absorb/tools.js';
import { AgentManager } from './agents/manager.js';
import { registerAgentManagerTools } from './agents/manager-tools.js';
import { TeachingEngine } from './teaching/engine.js';
import { MediaAssets } from './media/assets.js';
import { MediaEngine } from './media/engine.js';
import { ComfyUiClient } from './media/comfyui.js';
import { registerMediaTools } from './media/tools.js';
import { WeightInventory } from './weights/inventory.js';
import { DownloadManager } from './weights/downloads.js';
import { TrainingEngine } from './weights/training.js';
import { registerWeightTools } from './weights/tools.js';
import { TailscaleClient } from './model-center/tailscale.js';
import { LlamaRuntimeManager } from './model-center/llama.js';
import { ModelCenterService } from './model-center/service.js';
import { registerModelCenterTools } from './model-center/tools.js';
import { ProviderEngine } from './providers/engine.js';
import { registerProviderTools } from './providers/tools.js';
import { FeedEngine } from './feeds/engine.js';
import { registerFeedTools } from './feeds/tools.js';
import { CompanionPairing } from './companion/pairing.js';
import { OuroborosLoop } from './ouroboros/loop.js';
import { registerOuroborosTools } from './ouroboros/tools.js';
import { DeployEngine } from './deploy/engine.js';
import { DeployServer, DeployClient } from './deploy/transport.js';
import { registerDeployTools } from './deploy/tools.js';
import { registerAdvisorTools } from './advisor/tools.js';
import { StudioEngine } from './studio/engine.js';
import { MediaEditing } from './media/editing.js';
import { registerEditingTools } from './media/editing-tools.js';
import { TimelineEngine } from './media/timeline.js';
import { registerTimelineTools } from './media/timeline-tools.js';
import { MusicEngine } from './music/engine.js';
import { registerMusicTools } from './music/tools.js';
import { LocalCA } from './net/ca.js';
import { TlsProxyEngine } from './net/tls-proxy.js';
import { registerTlsTools } from './net/tls-tools.js';
import { AcmeClient } from './net/acme.js';
import { Gateway } from './net/gateway.js';
import { registerGatewayTools } from './net/gateway-tools.js';
import { HostEngine } from './hosting/engine.js';
import { registerHostingTools } from './hosting/tools.js';
import { FabricationEngine } from './fabrication/engine.js';
import { SimulationEngine } from './simulation/engine.js';
import { CircuitEngine } from './circuit/engine.js';
import { registerFabricationTools } from './fabrication/tools.js';
import { registerSimulationTools } from './simulation/tools.js';
import { registerCrmTools } from './crm/tools.js';
import { registerCircuitTools } from './circuit/tools.js';
import { MailEngine } from './mail/engine.js';
import { registerMailTools } from './mail/tools.js';
import { StudioBrowserManager } from './studio/browser.js';
import { registerStudioTools } from './studio/tools.js';
import { CompanionServer } from './companion/server.js';
import { CreationRegistry } from './creations/registry.js';
import { SnapshotEngine } from './creations/snapshots.js';
import { registerCreationTools } from './creations/tools.js';
import { DevWorktrees } from './dev/worktrees.js';
import { PrReview } from './dev/pr-review.js';
import { PrepushScanner } from './dev/prepush.js';
import { ProjectMap } from './dev/project-map.js';
import { TicketsClient } from './dev/tickets.js';
import { StageEngine } from './dev/stage-engine.js';
import { Sloplint } from './dev/sloplint.js';
import { Mesh } from './protocols/mesh.js';
import { AcpServer } from './protocols/acp.js';
import { McpAuthorizationRelay } from './protocols/oauth-relay.js';
import { ComposioClient } from './protocols/composio.js';
import { TeamSyncService } from './protocols/team-sync.js';
import { McpServerStore, McpClient } from './protocols/mcp-client.js';
import { McpServer, McpGrantStore } from './protocols/mcp-server.js';
import { McpAppsRegistry, registerMcpApps } from './mcp-apps/apps.js';

// M5: Channels, CRM, Pocket, Life, Zombie, Sites
import { ChannelManager, registerTools as registerM5Tools } from './channels/manager.js';
import { CrmManager } from './crm/crm.js';
import { StripeSync } from './crm/stripe-sync.js';
import { PocketEngine } from './pocket/engine.js';
import { PocketKitService } from './pocket/kits.js';
import { MadeKits } from './pocket/made-kits.js';
import { PocketTunnel } from './pocket/tunnel.js';
import { LifeAssistant } from './life/assistant.js';
import { ZombieHunter } from './zombie/hunter.js';
import { SitePublisher } from './sites/publisher.js';
import { WidgetRegistry, NearIntents } from './sites/widgets.js';

export class Agency {
  constructor(overrides = {}) {
    this.cfg = loadConfig(overrides);
    this.store = new Store(this.cfg.dbPath);
    this.bus = new Bus();
    this.keyring = new Keyring(this.cfg.keysDir);
    this.ledger = new Ledger(this.store, this.keyring, 'agency', this.bus);
    this.tracer = new Tracer(this.store, this.bus);
    this.policy = new PolicyEngine({
      store: this.store,
      ledger: this.ledger,
      bus: this.bus,
      policyFile: overrides.policyFile || null,
      initialPolicy: overrides.policy || null,
    });
    this.updater = new Updater({ cfg: this.cfg, currentVersion: '1.0.0', store: this.store, ledger: this.ledger });
    this.safetyFloors = new SafetyFloors();
    this.sentinel = new Watchdog({ store: this.store, ledger: this.ledger, bus: this.bus });
    this.watchdog = this.sentinel;
    this.vault = new Vault({ store: this.store, home: this.cfg.home, ledger: this.ledger, bus: this.bus });
    this.approvals = new Approvals({ store: this.store, keyring: this.keyring, ledger: this.ledger, bus: this.bus });
    this.attribution = new AttributionTracker({ store: this.store, ledger: this.ledger, bus: this.bus });

    // Edge + Model Router
    this.edge = new EdgeHub(this.cfg.edge, this.bus, this.ledger);
    this.router = new ModelRouter(this.cfg, {
      edgeHub: this.edge,
      tracer: this.tracer,
      bus: this.bus,
      store: this.store,
      vault: this.vault,
    });

    // Privacy Membrane
    this.membrane = new Membrane({
      store: this.store,
      ledger: this.ledger,
      bus: this.bus,
      ner: this.cfg.membrane?.ner === false
        ? null
        : async (text) => {
          const res = await this.router.chat({
            role: this.cfg.membrane?.nerRole || 'reason',
            privacy: 'private',
            json: true,
            temperature: 0,
            maxTokens: 400,
            messages: [
              {
                role: 'system',
                content: 'You find personal and confidential details in text. Reply with JSON only: {"entities":[{"text":"<exact substring>","type":"PERSON|ORG|ADDRESS|ACCOUNT|HEALTH|DATE_OF_BIRTH"}]}. Return {"entities":[]} if there are none.',
              },
              { role: 'user', content: String(text).slice(0, 4000) },
            ],
          });
          try {
            return JSON.parse(String(res.text).match(/\{[\s\S]*\}/)?.[0] || '{}').entities || [];
          } catch {
            return [];
          }
        },
    });
    this.router.membrane = this.membrane;

    // Memory & Knowledge Facts
    this.memory = new Memory({
      store: this.store,
      router: this.router,
      keyring: this.keyring,
      ledger: this.ledger,
      bus: this.bus,
    });
    this.knowledgeFacts = new KnowledgeFacts({ store: this.store, ledger: this.ledger, bus: this.bus });

    // Voice pipeline
    const vad = new SileroVad();
    const asr = new AsrEngine({ mode: overrides.voiceMode || 'loopback', vad });
    const tts = new TtsEngine({ mode: overrides.voiceMode || 'loopback' });
    const dictation = new DictationPipeline({ vad, asr, tts, policy: this.policy, bus: this.bus });
    this.voice = { vad, asr, tts, dictation };

    // Tool Registry (shared across M2..M5)
    this.tools = new ToolRegistry({
      cfg: this.cfg,
      approvals: this.approvals,
      ledger: this.ledger,
      tracer: this.tracer,
      bus: this.bus,
      safetyFloors: this.safetyFloors,
      membrane: this.membrane,
      policy: this.policy,
    });

    // Agents, Profiles, Importers, Laya Router, Runtime, Forge
    this.agents = new AgentRegistry({ store: this.store, keyring: this.keyring, ledger: this.ledger, bus: this.bus });
    this.laya = new LayaRouter({
      store: this.store,
      agents: this.agents,
      layaUrl: this.cfg.layaUrl || '',
      bus: this.bus,
    });
    this.profiles = new BotProfiles({
      workspaceDir: this.cfg.workspaceDir,
      registry: this.agents,
      ledger: this.ledger,
    });
    this.importers = new ConfigImporters({ registry: this.agents, store: this.store, ledger: this.ledger });
    this.runtime = new AgentRuntime({
      cfg: this.cfg,
      router: this.router,
      tools: this.tools,
      memory: this.memory,
      approvals: this.approvals,
      ledger: this.ledger,
      bus: this.bus,
      agents: this.agents,
      store: this.store,
      safetyFloors: this.safetyFloors,
      policy: this.policy,
      sandbox: runSandboxedJs,
    });
    this.forge = new Forge({ router: this.router, agents: this.agents, tools: this.tools });

    // User-centric teaching loop + agent spawning/lifecycle management.
    // Teaching is constructed here so the runtime can inject active lessons into prompts;
    // the manager is wired after the runtime exists (see below).
    this.teaching = new TeachingEngine({
      store: this.store,
      memory: this.memory,
      ledger: this.ledger,
      bus: this.bus,
    });
    this.runtime.teaching = this.teaching;
    this.teaching.runtime = this.runtime;
    this.agentManager = new AgentManager({
      store: this.store,
      agents: this.agents,
      runtime: this.runtime,
      forge: this.forge,
      tools: this.tools,
      memory: this.memory,
      ledger: this.ledger,
      bus: this.bus,
    });

    // Evolve: Crystallizer, Skill Foundry, Bench, Evolution, Examiner
    this.crystallizer = new Crystallizer({
      store: this.store,
      router: this.router,
      tools: this.tools,
      ledger: this.ledger,
      bus: this.bus,
      cfg: this.cfg,
      sandbox: runSandboxedJs,
      skillsDir: path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'skills'),
    });
    this.skillFoundry = new SkillFoundry({
      store: this.store,
      crystallizer: this.crystallizer,
      ledger: this.ledger,
      bus: this.bus,
      sandbox: runSandboxedJs,
    });
    this.runtime.crystallizer = this.crystallizer;
    this.bench = new Bench({ store: this.store, runtime: this.runtime, agents: this.agents, router: this.router, bus: this.bus });
    this.examiner = new Examiner({ store: this.store, router: this.router, agents: this.agents, bench: this.bench, ledger: this.ledger, bus: this.bus, sandbox: runSandboxedJs });
    this.evolution = new Evolution({ store: this.store, agents: this.agents, bench: this.bench, ledger: this.ledger, bus: this.bus, examiner: this.examiner });

    // M3: Orchestration, Verifier, Auditor, AutoFix, Flight School, Missions, Goals, Parallel Scenarios
    this.verifier = new Verifier({ store: this.store, ledger: this.ledger, bus: this.bus, workspaceDir: this.cfg.workspaceDir, router: this.router, approvals: this.approvals });
    this.auditor = new Auditor({ store: this.store, router: this.router, agents: this.agents, ledger: this.ledger, bus: this.bus });
    this.autofix = new AutoFix({ store: this.store, ledger: this.ledger, bus: this.bus });
    this.flightSchool = new FlightSchool({ store: this.store, ledger: this.ledger, bus: this.bus });
    this.logicChain = new LogicChain({ router: this.router, ledger: this.ledger, bus: this.bus });
    this.consensus = new Consensus({ runtime: this.runtime, router: this.router, agents: this.agents, bus: this.bus });
    this.missions = new MissionEngine({
      cfg: this.cfg,
      store: this.store,
      router: this.router,
      runtime: this.runtime,
      agents: this.agents,
      memory: this.memory,
      ledger: this.ledger,
      bus: this.bus,
      tracer: this.tracer,
      logicChain: this.logicChain,
      consensus: this.consensus,
      verifier: this.verifier,
      auditor: this.auditor,
      autofix: this.autofix,
      flightSchool: this.flightSchool,
    });
    this.crystallizer.missions = this.missions;
    this.goals = new GoalMonitor({ store: this.store, missions: this.missions, verifier: this.verifier, ledger: this.ledger, bus: this.bus });
    this.parallelScenarios = new ParallelScenarios({ store: this.store, runtime: this.runtime, router: this.router, ledger: this.ledger, bus: this.bus });

    // Swarm Board, Narrator, Worktrees
    const swarmDir = path.join(this.cfg.home, 'swarm');
    const board = new SwarmBoard({ dir: swarmDir, store: this.store, ledger: this.ledger, bus: this.bus, runtime: this.runtime });
    const narrator = new Narrator({ dir: swarmDir, board });
    const swarmWorktrees = new WorktreeCoordinator({ repoDir: this.cfg.workspaceDir, ledger: this.ledger, bus: this.bus });
    this.swarm = { board, narrator, worktrees: swarmWorktrees };

    // Workflows & Automation
    this.workflows = new WorkflowEngine({
      store: this.store,
      router: this.router,
      runtime: this.runtime,
      tools: this.tools,
      memory: this.memory,
      missions: this.missions,
      approvals: this.approvals,
      ledger: this.ledger,
      bus: this.bus,
      tracer: this.tracer,
    });
    this.triggers = new TriggerManager({ workflows: this.workflows, bus: this.bus, ledger: this.ledger });
    const scheduler = new RoutineScheduler({
      store: this.store,
      agents: this.agents,
      runtime: this.runtime,
      missions: this.missions,
      bus: this.bus,
      ledger: this.ledger,
      cfg: this.cfg,
    });
    const discovery = new AutomationDiscovery({ store: this.store, bus: this.bus, ledger: this.ledger });
    this.automation = { scheduler, discovery, sidecar, ical };

    // Dreamer, Continuity
    this.dreamer = new Dreamer({ cfg: this.cfg, store: this.store, router: this.router, memory: this.memory, keyring: this.keyring, ledger: this.ledger, bus: this.bus });
    this.continuity = new Continuity(this);
    this.kuramotoConsensus = kuramotoConsensus;

    // M4: Sandbox, Browser, CUA, Remote Desktop, AgentDB, Dev Mode
    this.sandbox = new SandboxRuntime({ cfg: this.cfg, policy: this.policy, ledger: this.ledger, workspaceDir: this.cfg.workspaceDir, store: this.store });
    const browserIdentity = new BrowserIdentity();
    this.browser = new BrowserCdp({ cfg: this.cfg, sandbox: this.sandbox, identity: browserIdentity, vault: this.vault, ledger: this.ledger, bus: this.bus, approvals: this.approvals, policy: this.policy });
    this.previewProxy = new BrowserPreviewProxy({ sandbox: this.sandbox });
    this.cua = new ComputerUse({ driver: 'loopback', ledger: this.ledger, bus: this.bus });
    this.remoteDesktop = new RemoteDesktop({ cua: this.cua, ledger: this.ledger, bus: this.bus });
    this.skydive = new VisualOperator({ home: this.cfg.home, cfg: this.cfg, sandbox: this.sandbox, router: this.router, ledger: this.ledger, bus: this.bus, approvals: this.approvals, policy: this.policy });
    this.desktopBridge = new DesktopBridge({ home: this.cfg.home, router: this.router, ledger: this.ledger, bus: this.bus });
    this.skydive.desktopBridge = this.desktopBridge;
    this.absorb = new AbsorbEngine({ home: this.cfg.home, store: this.store, sandbox: this.sandbox, router: this.router, memory: this.memory, knowledgeFacts: this.knowledgeFacts, identity: browserIdentity, ledger: this.ledger, bus: this.bus });
    this.webview = new WebviewEngine({ home: this.cfg.home, sandbox: this.sandbox, identity: browserIdentity, store: this.store, ledger: this.ledger });
    this.mediaAssets = new MediaAssets({ store: this.store, home: this.cfg.home, ledger: this.ledger, bus: this.bus });
    this.recording = new RecordingEngine({ home: this.cfg.home, assets: this.mediaAssets, store: this.store, ledger: this.ledger, bus: this.bus, ffmpegPath: this.cfg.studio?.ffmpeg, ffprobePath: this.cfg.studio?.ffprobe });
    this.comfyui = new ComfyUiClient({
      baseUrl: this.cfg.media?.comfyuiUrl || undefined,
      allowRemote: Boolean(this.cfg.media?.comfyuiAllowRemote),
    });
    this.media = new MediaEngine({ store: this.store, assets: this.mediaAssets, comfyui: this.comfyui, ledger: this.ledger, bus: this.bus });
    this.editing = new MediaEditing({ home: this.cfg.home, store: this.store, assets: this.mediaAssets, ledger: this.ledger, bus: this.bus, ffmpegPath: this.cfg.studio?.ffmpeg, ffprobePath: this.cfg.studio?.ffprobe });
    this.timeline = new TimelineEngine({ home: this.cfg.home, store: this.store, assets: this.mediaAssets, editing: this.editing, ledger: this.ledger, bus: this.bus });
    this.music = new MusicEngine({ home: this.cfg.home, store: this.store, assets: this.mediaAssets, ledger: this.ledger, bus: this.bus });
    this.hosting = new HostEngine({ store: this.store, ledger: this.ledger, bus: this.bus });
    const weightsHome = path.join(this.cfg.home, 'weights');
    fs.mkdirSync(weightsHome, { recursive: true });
    this.weightInventory = new WeightInventory({
      store: this.store, ledger: this.ledger, bus: this.bus, home: weightsHome,
      ollama: {
        url: this.cfg.ollama?.url || 'http://127.0.0.1:11434',
        modelsDir: this.cfg.weights?.ollamaModelsDir || this.cfg.ollama?.modelsDir || process.env.OLLAMA_MODELS || null,
      },
    });
    this.downloads = new DownloadManager({ store: this.store, ledger: this.ledger, bus: this.bus, destDir: path.join(weightsHome, 'downloads') });
    this.training = new TrainingEngine({
      store: this.store, ledger: this.ledger, bus: this.bus, home: weightsHome,
      inventory: this.weightInventory,
      trainerCommand: this.cfg.weights?.trainerCommand || null,
    });
    this.tailscaleClient = new TailscaleClient();
    this.llamaRuntimes = new LlamaRuntimeManager({
      store: this.store,
      ledger: this.ledger,
      bus: this.bus,
      home: weightsHome,
      inventory: this.weightInventory,
      router: this.router,
      vault: this.vault,
      tailscale: this.tailscaleClient,
      serverPath: this.cfg.modelCenter?.llamaServerPath || null,
      serverArgPrefix: Array.isArray(this.cfg.modelCenter?.llamaServerArgPrefix) ? this.cfg.modelCenter.llamaServerArgPrefix : [],
      startupTimeoutMs: this.cfg.modelCenter?.startupTimeoutMs || 180000,
    });
    this.modelCenter = new ModelCenterService({
      store: this.store,
      ledger: this.ledger,
      bus: this.bus,
      home: weightsHome,
      inventory: this.weightInventory,
      downloads: this.downloads,
      router: this.router,
      agents: this.agents,
      workflows: this.workflows,
      vault: this.vault,
      runtimeManager: this.llamaRuntimes,
      tailscale: this.tailscaleClient,
    });
    this.feeds = new FeedEngine({
      store: this.store, ledger: this.ledger, bus: this.bus, sandbox: this.sandbox,
      allowLoopback: Boolean(this.cfg.feeds?.allowLoopback),
    });
    this.creations = new CreationRegistry({ store: this.store, ledger: this.ledger, workspaceDir: this.cfg.workspaceDir });
    this.fabrication = new FabricationEngine({ home: this.cfg.home, store: this.store, creations: this.creations, ledger: this.ledger, bus: this.bus });
    this.simulation = new SimulationEngine({ home: this.cfg.home, store: this.store, ledger: this.ledger, bus: this.bus });
    this.circuit = new CircuitEngine({ home: this.cfg.home, store: this.store, creations: this.creations, ledger: this.ledger, bus: this.bus });
    this.localCA = new LocalCA({ home: this.cfg.home, store: this.store, ledger: this.ledger });
    this.tlsProxy = new TlsProxyEngine({ home: this.cfg.home, store: this.store, ca: this.localCA, ledger: this.ledger, bus: this.bus });
    this.acme = new AcmeClient({ home: this.cfg.home, store: this.store, ledger: this.ledger, bus: this.bus, staging: Boolean(this.cfg.acme?.staging) });
    this.gateway = new Gateway({ home: this.cfg.home, store: this.store, ca: this.localCA, acme: this.acme, ledger: this.ledger, bus: this.bus });
    this.mail = new MailEngine({ store: this.store, ledger: this.ledger, bus: this.bus, cfg: this.cfg.mail || {}, ca: this.localCA });
    this.companionPairing = new CompanionPairing({ store: this.store, ledger: this.ledger });
    this.ouroboros = new OuroborosLoop({ store: this.store, ledger: this.ledger });
    this.deploy = new DeployEngine({ store: this.store, ledger: this.ledger, home: this.cfg.home });
    this.deployTransport = new DeployServer({ ca: this.localCA, home: this.cfg.home, store: this.store, ledger: this.ledger, bus: this.bus });
    this.deployClient = new DeployClient({ ca: this.localCA });
    this.studioBrowser = new StudioBrowserManager({});
    this.studio = new StudioEngine({
      store: this.store, ledger: this.ledger, bus: this.bus, home: this.cfg.home,
      desktopBridge: this.desktopBridge, browserManager: this.studioBrowser,
      ffmpegPath: this.cfg.studio?.ffmpeg, ffprobePath: this.cfg.studio?.ffprobe,
    });
    this.companionServer = new CompanionServer({
      agency: this, pairing: this.companionPairing,
      host: this.cfg.companion?.host || '0.0.0.0',
      port: this.cfg.companion?.port ?? 8791,
    });
    this.snapshots = new SnapshotEngine({ store: this.store, ledger: this.ledger, workspaceDir: this.cfg.workspaceDir, exportDir: this.cfg.exportDir });
    this.agentDb = new AgentDbSandbox({ cfg: this.cfg, home: this.cfg.home, ledger: this.ledger });

    const devWorktrees = new DevWorktrees({ cfg: this.cfg, store: this.store, ledger: this.ledger, workspaceDir: this.cfg.workspaceDir });
    const prReview = new PrReview({ store: this.store, ledger: this.ledger });
    const prepush = new PrepushScanner({ store: this.store, ledger: this.ledger });
    const projectMap = new ProjectMap({ store: this.store });
    const tickets = new TicketsClient({ store: this.store, mockMode: true, ledger: this.ledger });
    const stageEngine = new StageEngine({ ledger: this.ledger });
    const sloplint = new Sloplint();
    this.dev = { worktrees: devWorktrees, prReview, prepush, projectMap, tickets, stageEngine, sloplint };

    // M4: Mesh, ACP, OAuth Relay, Composio, TeamSync, MCP Client/Server/Apps
    this.mesh = new Mesh({
      cfg: this.cfg,
      store: this.store,
      keyring: this.keyring,
      ledger: this.ledger,
      bus: this.bus,
      memory: this.memory,
      runtime: this.runtime,
      agents: this.agents,
      crystallizer: this.crystallizer,
    });
    this.acp = new AcpServer({ store: this.store, runtime: this.runtime, previewProxy: this.previewProxy, ledger: this.ledger, bus: this.bus });
    const baseServerUrl = `http://${this.cfg.host}:${this.cfg.port}`;
    this.oauthRelay = new McpAuthorizationRelay({ store: this.store, ledger: this.ledger, redirectUri: `${baseServerUrl}/api/mcp/oauth/callback` });
    this.providers = new ProviderEngine({ store: this.store, vault: this.vault, ledger: this.ledger, bus: this.bus, callbackBase: this.cfg.providers?.callbackBase || baseServerUrl });
    this.composio = new ComposioClient({ mockMode: true, ledger: this.ledger });
    this.teamSync = new TeamSyncService({ keyring: this.keyring, ledger: this.ledger });
    this.mcpStore = new McpServerStore({ store: this.store, policy: this.policy });
    this.mcpClients = [];
    this.mcpGrants = new McpGrantStore({ store: this.store });
    this.mcpServer = new McpServer(this, { grants: this.mcpGrants });
    this.mcpApps = registerMcpApps(this.mcpServer, this);

    // M5: Channels, CRM, Pocket, Life, Zombie, Sites
    this.channels = new ChannelManager({
      store: this.store,
      ledger: this.ledger,
      bus: this.bus,
      runAgent: async ({ agentId, task, context }) => {
        const res = await this.runtime.run(agentId, task, context || {});
        return res?.final ?? res;
      },
      config: { emailMode: 'loopback' },
    });
    this.email = this.channels.adapters.email;
    this.crm = new CrmManager({ store: this.store, ledger: this.ledger, bus: this.bus, approvals: this.approvals });
    this.stripeSync = new StripeSync({ crm: this.crm, mode: 'loopback' });
    this.pocket = new PocketEngine({ store: this.store, bus: this.bus, ledger: this.ledger });
    this.pocketKits = new PocketKitService({ engine: this.pocket });
    this.madeKits = new MadeKits({ store: this.store, ledger: this.ledger, bus: this.bus });
    this.pocketTunnel = new PocketTunnel({ engine: this.pocket, store: this.store, baseUrl: baseServerUrl });
    this.life = new LifeAssistant({ store: this.store, ledger: this.ledger, bus: this.bus });
    this.zombie = new ZombieHunter({ store: this.store, ledger: this.ledger, bus: this.bus });
    this.sites = new SitePublisher({ store: this.store, ledger: this.ledger, bus: this.bus, baseUrl: baseServerUrl });
    this.widgets = new WidgetRegistry({ store: this.store, bus: this.bus });
    this.nearIntents = new NearIntents({ store: this.store, ledger: this.ledger, bus: this.bus, approvals: this.approvals, mode: 'loopback' });

    // Crystallizer wiring (matches eyeoverthink-agency)
    this.crystallizer.seeker = (task, final, opts) => this.seekSkills(task, final, opts);
    this.crystallizer.agentAnswer = async (task, agentId = this.cfg.skills?.auditAgent || 'tycho') => (
      agentId === 'gemini'
        ? this.geminiAnswer(task)
        : agentId === 'program'
          ? this.programAnswer(task)
          : (await this.runtime.run(agentId, task, { skillFirst: false, check: false })).final
    );
    this.crystallizer.cloudVoice = { available: () => this.cfg.skills?.cloudJudge !== false && this.edge.available };
    this.crystalQueue = Promise.resolve();
    this.bus.on('mission.status', (e) => {
      const c = this.cfg.crystallize || {};
      if (e.status !== 'completed' || c.auto === false) return;
      const m = this.missions.get(e.missionId);
      if (!m || (m.score ?? 0) < (c.minScore ?? 0.85) || m.options?.privacy === 'private') return;
      this.crystalQueue = this.crystalQueue.then(async () => {
        try {
          await this.crystallizer.crystallize(this.crystallizer.missionSource(e.missionId));
        } catch (err) {
          this.bus.publish('skill.reject', { name: null, reason: errorMessage(err) });
        }
      });
    });

    this.timers = [];

    // Register tools from M4, M2, M3, M5, and agency-level tools
    registerBuiltinTools(this.tools, {
      cfg: this.cfg,
      memory: this.memory,
      ledger: this.ledger,
      store: this.store,
      attribution: this.attribution,
      sandbox: this.sandbox,
      browser: this.browser,
      previewProxy: this.previewProxy,
      cua: this.cua,
      agentDb: this.agentDb,
      vault: this.vault,
      policy: this.policy,
      bus: this.bus,
      mcpStore: this.mcpStore,
    });
    registerM2Tools(this.tools, {
      store: this.store,
      runtime: this.runtime,
      agents: this.agents,
      bus: this.bus,
      cfg: this.cfg,
      crystallizer: this.crystallizer,
      skillFoundry: this.skillFoundry,
      workspaceDir: this.cfg.workspaceDir,
    });
    registerSkydiveTools(this.tools, { skydive: this.skydive, desktop: this.desktopBridge });
    registerAbsorbTools(this.tools, this.absorb);
    registerWebviewTools(this.tools, this.webview);
    registerRecordingTools(this.tools, this.recording, {
      startCaptureForSession: async (sessionId, opts) => {
        const session = this.desktopBridge.get(sessionId);
        if (!session) throw new Error('desktop session not found — start one first (consent discipline)');
        if (session.status !== 'running') throw new Error(`desktop session is ${session.status}, not running`);
        const producer = async () => {
          const capture = await this.desktopBridge.capture(sessionId, { actor: opts.actor || 'agent' });
          return Buffer.from(capture.dataBase64, 'base64');
        };
        return await this.recording.startCaptureLoop({ frameProducer: producer, ...opts });
      },
    });
    registerAgentManagerTools(this.tools, { manager: this.agentManager, teaching: this.teaching });
    registerMediaTools(this.tools, { assets: this.mediaAssets, media: this.media, comfyui: this.comfyui });
    registerEditingTools(this.tools, { editing: this.editing });
    registerTimelineTools(this.tools, { timeline: this.timeline });
    registerMusicTools(this.tools, { music: this.music });
    registerTlsTools(this.tools, { ca: this.localCA, tlsProxy: this.tlsProxy });
    registerGatewayTools(this.tools, { gateway: this.gateway, acme: this.acme });
    registerHostingTools(this.tools, { hosting: this.hosting });
    registerFabricationTools(this.tools, { fabrication: this.fabrication });
    registerSimulationTools(this.tools, { simulation: this.simulation });
    registerCrmTools(this.tools, { crm: this.crm });
    registerCircuitTools(this.tools, { circuit: this.circuit });
    registerProviderTools(this.tools, { providers: this.providers });
    registerMailTools(this.tools, { mail: this.mail });
    registerWeightTools(this.tools, { inventory: this.weightInventory, downloads: this.downloads, training: this.training });
    registerModelCenterTools(this.tools, { modelCenter: this.modelCenter, runtimes: this.llamaRuntimes });
    registerFeedTools(this.tools, { feeds: this.feeds });
    registerCreationTools(this.tools, { creations: this.creations, snapshots: this.snapshots });
    registerOuroborosTools(this.tools, { ouroboros: this.ouroboros });
    registerDeployTools(this.tools, { deploy: this.deploy, transport: this.deployTransport, deployClient: this.deployClient });
    registerAdvisorTools(this.tools);
    registerStudioTools(this.tools, { studio: this.studio });
    registerWorkflowTools(this.tools, { workflows: this.workflows });
    registerSchedulerTools(this.tools, { scheduler: this.automation.scheduler });
    const m5RegistryAdapter = {
      register: (def) => this.tools.register({
        ...def,
        params: def.params || def.parameters || def.inputSchema || { type: 'object', properties: {} },
        risk: def.risk || (def.approval ? 'approval' : 'safe'),
        run: def.run || def.execute || def.handler,
      }),
    };
    registerM5Tools(m5RegistryAdapter, {
      store: this.store,
      ledger: this.ledger,
      bus: this.bus,
      approvals: this.approvals,
      channels: this.channels,
      email: this.email,
      crm: this.crm,
      stripeSync: this.stripeSync,
      pocket: this.pocket,
      pocketKits: this.pocketKits,
      madeKits: this.madeKits,
      pocketTunnel: this.pocketTunnel,
      life: this.life,
      zombie: this.zombie,
      sites: this.sites,
      widgets: this.widgets,
      nearIntents: this.nearIntents,
    });
    this.#registerAgencyTools();
  }

  #registerAgencyTools() {
    if (!this.tools.has('delegate')) {
      this.tools.register({
        name: 'delegate',
        category: 'agents',
        description: 'Ask another specialist agent to do a sub-task and return its answer.',
        params: {
          type: 'object',
          required: ['agent', 'task'],
          properties: {
            agent: { type: 'string', maxLength: 64 },
            task: { type: 'string', maxLength: 6000 },
          },
        },
        timeoutMs: 600000,
        run: async ({ agent, task }, ctx) => {
          if ((ctx.depth || 0) >= 2) throw new Error('delegation depth limit (2) reached');
          if (agent === ctx.agentId) throw new Error('an agent cannot delegate to itself');
          const r = await this.runtime.run(agent, task, {
            missionId: ctx.missionId,
            span: ctx.span,
            depth: (ctx.depth || 0) + 1,
            privacy: ctx.privacy,
          });
          return { agent, confidence: r.confidence, answer: r.final };
        },
      });
    }

    if (!this.tools.has('mesh_send')) {
      this.tools.register({
        name: 'mesh_send',
        category: 'mesh',
        description: 'Send a signed message to a peer agency (human approval required).',
        risk: 'approval',
        params: {
          type: 'object',
          required: ['peer', 'type', 'body'],
          properties: {
            peer: { type: 'string', maxLength: 60 },
            type: { type: 'string', enum: ['message', 'memory.share', 'task.request'] },
            body: { type: 'object' },
          },
        },
        run: ({ peer, type, body }) => this.mesh.send(peer, type, body),
      });
    }
  }

  /** Seed agents/workflows, import manifests & bot profiles, connect MCP servers, resume missions, start schedulers. */
  async boot({ schedulers = true, resume = true, includePresets = false } = {}) {
    this.crystallizer.load();
    const known = new Set(this.tools.catalog().map((t) => t.name));
    this.agents.seed(known, { includePresets });
    for (const w of SEED_WORKFLOWS) {
      if (!this.workflows.get(w.id)) this.workflows.save(w);
    }
    if (this.cfg.manifestDirs?.length) {
      this.manifestImport = this.agents.importManifests(this.cfg.manifestDirs, known);
    }
    try {
      this.profiles.syncToRegistry(this.agents);
    } catch { /* ignore profile sync errors on boot */ }

    for (const spec of this.cfg.mcpServers || []) {
      try {
        const chk = this.policy.checkMcpServer(spec.name, { inRegistry: false });
        if (!chk.allow) continue;
        const c = await new McpClient({ ...spec, oauthRelay: this.oauthRelay, policy: this.policy }).connect();
        const names = await c.registerInto(this.tools);
        this.mcpClients.push(c);
        this.bus.publish('mcp.connected', { name: spec.name, tools: names.length });
      } catch (e) {
        this.bus.publish('mcp.error', { name: spec.name, error: errorMessage(e) });
      }
    }

    await this.router.refresh();
    try { this.trainingReconciled = this.training.reconcile(); } catch { this.trainingReconciled = 0; }
    this.ledger.append('agency.boot', { pid: process.pid, node: process.version, agents: this.agents.list().length }, 'agency');
    if (resume) this.resumed = this.missions.resumeInterrupted();
    if (schedulers) this.#startSchedulers();
    return this;
  }

  #startSchedulers() {
    if (this.cfg.dream?.enabled) {
      const t = setInterval(() => {
        if (this.missions.active.size === 0) {
          this.dreamer.cycle().catch((e) => this.bus.publish('dream.error', { error: errorMessage(e) }));
        }
      }, (this.cfg.dream.intervalMinutes || 30) * 60000);
      t.unref?.();
      this.timers.push(t);
    }
    const autoTimer = setInterval(() => {
      this.autonomyTick().catch((e) => this.bus.publish('autonomy.error', { error: errorMessage(e) }));
    }, (this.cfg.autonomy?.intervalMinutes || 15) * 60000);
    autoTimer.unref?.();
    this.timers.push(autoTimer);
    this.automation.scheduler.start(30000);
    this.goals.start(60000);
  }

  // ----- standing goals (autonomy): opt-in, one mission at a time -----
  goalsLegacy() { return this.store.kvGet('autonomy:goals', []); }
  addGoal(goal, everyHours = 24) {
    const list = this.goalsLegacy();
    const g = {
      id: newId('goal'),
      goal: String(goal).slice(0, 2000),
      everyHours: Math.max(1, +everyHours || 24),
      lastRun: null,
      created: nowIso(),
    };
    list.push(g);
    this.store.kvSet('autonomy:goals', list);
    this.ledger.append('autonomy.goal', { id: g.id, everyHours: g.everyHours }, 'operator');
    return g;
  }
  removeGoal(id) { this.store.kvSet('autonomy:goals', this.goalsLegacy().filter((g) => g.id !== id)); }

  async autonomyTick() {
    if (!this.store.kvGet('autonomy:enabled', this.cfg.autonomy?.enabled) || this.missions.active.size > 0) return null;
    const list = this.goalsLegacy();
    const due = list.find((g) => !g.lastRun || Date.now() - Date.parse(g.lastRun) > g.everyHours * 3600000);
    if (!due) return null;
    due.lastRun = nowIso();
    this.store.kvSet('autonomy:goals', list);
    const m = this.missions.create(due.goal, { mode: 'standard' });
    this.bus.publish('autonomy.mission', { goalId: due.id, missionId: m.id, goal: truncate(due.goal, 120) });
    return m;
  }

  pickAnswerer(task, fallback = 'tycho') {
    const cfg = this.cfg.skills || {};
    if (cfg.measuredAnswerer === false) return { agentId: fallback, reason: 'measured choice off' };
    const nums = (String(task).match(/\d+(?:\.\d+)?/g) || []).length;
    const study = this.store.kvGet('judge:study', null);
    const held = this.store.kvGet('judge:heldout', null);
    if (nums < 2) return { agentId: fallback, reason: 'outside the measured domain (fewer than 2 stated numbers)' };
    if (!study || study.items < 10) return { agentId: fallback, reason: 'no voice study yet' };
    const local = (study.voices || []).filter((v) => v !== 'gemini' && this.agents.get(v));
    const best = local.sort((a, b) => study.accuracy[b] - study.accuracy[a])[0];
    if (!best || best === fallback) return { agentId: fallback, reason: 'the default agent is already the most accurate' };
    const margin = study.accuracy[best] - (study.accuracy[fallback] ?? 0);
    if (margin < (cfg.answererMargin ?? 0.15)) return { agentId: fallback, reason: `margin ${margin.toFixed(2)} below ${cfg.answererMargin ?? 0.15}` };
    if (!held || !(held.accuracy?.[best] > (held.accuracy?.[fallback] ?? 1))) return { agentId: fallback, reason: `${best} not yet confirmed on a held-out study` };
    return {
      agentId: best,
      reason: `measured: ${best} ${Math.round(study.accuracy[best] * 100)}% vs ${fallback} ${Math.round((study.accuracy[fallback] ?? 0) * 100)}%`,
    };
  }

  async ask(agentId, task, opts = {}) {
    let pick = null;
    if (agentId === 'auto') {
      pick = this.pickAnswerer(task, this.cfg.skills?.defaultAgent || 'tycho');
      agentId = pick.agentId;
      this.ledger.append('agent.pick', { agentId, reason: pick.reason }, 'agency');
    }
    const last = (kind) => this.ledger.list({ limit: 1, kind })[0]?.seq ?? 0;
    const before = { miss: last('skill.route_miss'), shadow: last('skill.shadow'), gap: last('skill.gap') };
    const { result, meter } = await this.router.metered(() => this.runtime.run(agentId, task, opts));
    const after = (kind, seq) => this.ledger.list({ limit: 5, kind }).filter((e) => e.seq > seq).map((e) => e.data)[0] || null;
    const miss = result.skill ? null : after('skill.route_miss', before.miss);
    const shadow = after('skill.shadow', before.shadow);
    return {
      ...result,
      pick,
      meter,
      route: {
        skill: result.skill || null,
        zeroCall: Boolean(result.binder),
        declined: miss?.reason || null,
        shadow,
        gap: after('skill.gap', before.gap),
      },
    };
  }

  async seekSkills(task, final, { agentId = null, missionId = null } = {}) {
    if (this.cfg.skills?.seek === false || !final) return null;
    const peers = this.mesh.peers().filter((p) => p.trust === 'trusted');
    if (!peers.length) return null;
    const local = this.crystallizer.list();
    const known = new Set([...local.map((s) => s.name), ...local.map((s) => s.code_sha256)]);
    const cands = [];
    for (const peer of peers) {
      let cat = [];
      try { cat = await this.mesh.catalog(peer.id); } catch { continue; }
      for (const e of cat) {
        if (!e?.name || known.has(e.name) || known.has(e.code_sha256)) continue;
        const r = relevance(e, task, this.cfg.skills?.minOverlap ?? 1);
        if (r.ok) cands.push({ peer, entry: e, score: r.score });
      }
    }
    cands.sort((x, y) => y.score - x.score || (y.entry.uses || 0) - (x.entry.uses || 0));
    for (const c of cands.slice(0, this.cfg.skills?.seekMax ?? 2)) {
      const imp = await this.mesh.requestSkill(c.peer.id, c.entry.name).catch((e) => ({ imported: false, reason: errorMessage(e) }));
      const verdict = imp.imported ? await this.crystallizer.trialNow?.(task, final, { agentId, missionId }) : null;
      this.ledger.append('skill.seek', {
        peer: c.peer.id,
        name: c.entry.name,
        score: c.score,
        imported: imp.imported,
        reason: truncate(imp.reason || '', 200),
        trial: verdict ? { agree: verdict.agree, status: verdict.status } : null,
      }, 'agency');
      this.bus.publish('skill.seek', { peer: c.peer.name, name: c.entry.name, imported: imp.imported });
      if (imp.imported) return { peer: c.peer.name, name: c.entry.name, imported: imp, trial: verdict };
    }
    return null;
  }

  async programAnswer(task) {
    if (this.cfg.skills?.programVoice === false) return null;
    const r = await programVoice(task, { router: this.router, sandbox: runSandboxedJs });
    this.ledger.append('judge.program', {
      taskSha256: sha256(String(task)),
      verdict: r.verdict,
      answer: r.answer,
      votes: r.votes.map((v) => ({ role: v.role, model: v.model || null, answer: v.answer ?? null, error: v.error || null })),
    }, 'agency');
    return r.answer == null ? null : `FINAL ${r.answer}`;
  }

  async geminiAnswer(task) {
    const found = detect(task, { terms: this.membrane.terms() });
    if (found.length) {
      this.ledger.append('judge.cloud_refused', { reason: 'sensitive values in the task', types: [...new Set(found.map((x) => x.type))] }, 'agency');
      return null;
    }
    const day = new Date().toISOString().slice(0, 10);
    const key = `judge:cloud:${day}`;
    const used = this.store.kvGet(key, 0);
    if (used >= (this.cfg.skills?.cloudJudgeDailyMax ?? 200)) return null;
    this.store.kvSet(key, used + 1);
    const res = await this.router.chat({
      model: 'edge:prefer_in_cloud',
      role: 'reason',
      privacy: 'normal',
      origin: 'judge',
      temperature: 0.1,
      maxTokens: 600,
      messages: [
        { role: 'system', content: 'You are an independent checker. Solve the task yourself, step by step and briefly. End with one line: FINAL: <number>' },
        { role: 'user', content: String(task).slice(0, 3000) },
      ],
    });
    if (!String(res.provider || '').startsWith('edge/')) return null;
    const fin = String(res.text).match(/FINAL:\s*\$?\s*(-?[\d,]*\.?\d+)/i);
    this.bus.publish('skill.judge_voice', { voice: 'gemini', inferenceSource: res.inferenceSource || null });
    return fin ? `FINAL ${fin[1]}` : res.text;
  }

  async status() {
    const tables = ['agents', 'missions', 'memories', 'ledger', 'workflows', 'dreams', 'peers', 'channels', 'crm_customers', 'pocket_apps', 'hosted_sites'];
    const counts = Object.fromEntries(tables.map((t) => [t, this.store.get(`SELECT COUNT(*) AS n FROM ${t}`).n]));
    return {
      name: this.cfg.name,
      version: '1.0.0',
      identity: this.keyring.get('agency').toPublic(),
      counts,
      activeMissions: [...this.missions.active.keys()],
      pendingApprovals: this.approvals.list('pending', 50).length,
      autonomy: { enabled: this.store.kvGet('autonomy:enabled', this.cfg.autonomy?.enabled), goals: this.goalsLegacy().length },
      edge: this.edge.snapshot(),
      memory: this.memory.stats(),
      tools: this.tools.names().length,
      policy: this.policy.getPolicy(),
      uptimeSec: Math.round(process.uptime()),
    };
  }

  async shutdown() {
    await this.gateway?.stop().catch(() => {});
    await this.tlsProxy?.shutdown().catch(() => {});
    await this.llamaRuntimes?.shutdown().catch(() => {});
    await this.deployTransport?.stop().catch(() => {});
    for (const t of this.timers) clearInterval(t);
    this.timers.length = 0;
    this.automation.scheduler.stop();
    this.goals.stop();
    this.missions.shuttingDown = true;
    for (const [, ctrl] of this.missions.active) ctrl.abort(new Error('shutdown'));
    await new Promise((r) => setTimeout(r, 40));
    for (const c of this.mcpClients) {
      try { c.close(); } catch { /* ignore */ }
    }
    this.mcpClients.length = 0;
    try { await this.companionServer?.stop(); } catch { /* ignore */ }
    try { this.agentDb.closeAll(); } catch { /* ignore */ }
    try { this.sandbox.shutdown(); } catch { /* ignore */ }
    try { this.remoteDesktop.shutdown(); } catch { /* ignore */ }
    try { await this.skydive.closeAll(); } catch { /* ignore */ }
    try { await this.desktopBridge.closeAll(); } catch { /* ignore */ }
    try { this.channels.shutdown(); } catch { /* ignore */ }
    try { await this.previewProxy.close(); } catch { /* ignore */ }
    try { await this.dev.tickets.mockServer?.close(); } catch { /* ignore */ }
    try { await this.composio.closeMockServer(); } catch { /* ignore */ }
    try { await this.swarm.worktrees.shutdown(); } catch { /* ignore */ }
    try { this.dev.worktrees.shutdown(); } catch { /* ignore */ }
    try { await this.studioBrowser.shutdown(); } catch { /* ignore */ }
    try { await this.hosting.shutdown(); } catch { /* ignore */ }
    try { await this.mail.shutdown(); } catch { /* ignore */ }
    try { this.ledger.append('agency.shutdown', { pid: process.pid }, 'agency'); } catch { /* ignore if already closed */ }
    this.store.close();
  }
}
