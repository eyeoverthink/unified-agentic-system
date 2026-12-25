// Devin Quick Input / Command Palette (`mountQuickInputPalette`, 137 named COMMANDS).

export const COMMANDS = Object.freeze([
  // Navigation & Chrome (14)
  { id: 'NavigateHome', label: 'Navigate Home', category: 'Navigation', tab: 'scott-os' },
  { id: 'NavigateBack', label: 'Navigate Back', category: 'Navigation' },
  { id: 'NavigateForward', label: 'Navigate Forward', category: 'Navigation' },
  { id: 'ToggleSidebar', label: 'Toggle Sidebar', category: 'Navigation' },
  { id: 'ToggleCommandPalette', label: 'Toggle Command Palette', category: 'Navigation' },
  { id: 'ShowShortcutCheatSheet', label: 'Show Shortcut Cheat Sheet', category: 'Navigation' },
  { id: 'WindowTabNew', label: 'New Window Tab', category: 'Navigation' },
  { id: 'WindowTabClose', label: 'Close Window Tab', category: 'Navigation' },
  { id: 'WindowTabNext', label: 'Next Window Tab', category: 'Navigation' },
  { id: 'WindowTabPrev', label: 'Previous Window Tab', category: 'Navigation' },
  { id: 'SessionTabNew', label: 'New Session Tab', category: 'Navigation', tab: 'sessions' },
  { id: 'SessionTabClose', label: 'Close Session Tab', category: 'Navigation', tab: 'sessions' },
  { id: 'SessionTabNext', label: 'Next Session Tab', category: 'Navigation', tab: 'sessions' },
  { id: 'SessionTabPrev', label: 'Previous Session Tab', category: 'Navigation', tab: 'sessions' },

  // Agent / Session Workspace (26)
  { id: 'SessionFocusChat', label: 'Focus Session Chat', category: 'Session', tab: 'sessions' },
  { id: 'SessionStopDevin', label: 'Stop Active Agent', category: 'Session' },
  { id: 'SessionRename', label: 'Rename Session', category: 'Session' },
  { id: 'SessionToggleDone', label: 'Toggle Session Done', category: 'Session' },
  { id: 'SessionArchive', label: 'Archive Session', category: 'Session' },
  { id: 'SessionFork', label: 'Fork Session From Step', category: 'Session', tab: 'sessions' },
  { id: 'SessionRevert', label: 'Revert Session Step', category: 'Session', tab: 'sessions' },
  { id: 'SessionExportHandoff', label: 'Export Session Handoff', category: 'Session' },
  { id: 'SessionImportHandoff', label: 'Import Session Handoff', category: 'Session' },
  { id: 'ToggleAgentAskMode', label: 'Toggle Agent Ask Mode', category: 'Session' },
  { id: 'ToggleAskModeMenu', label: 'Open Ask Mode Menu', category: 'Session' },
  { id: 'SwitchToNextMode', label: 'Switch To Next Permission Mode', category: 'Session' },
  { id: 'ToggleAgentLocation', label: 'Switch Agent Location (local/ssh/wsl/cloud)', category: 'Session' },
  { id: 'ToggleWorkspacePanel', label: 'Toggle Workspace Panel', category: 'Workspace', tab: 'ide' },
  { id: 'ToggleTerminal', label: 'Toggle Terminal', category: 'Workspace', tab: 'ide' },
  { id: 'ToggleAuxDrawer', label: 'Toggle Auxiliary Drawer', category: 'Workspace' },
  { id: 'IdeQuickOpenFile', label: 'Quick Open File', category: 'Workspace', tab: 'ide' },
  { id: 'IdeOpenFile', label: 'Open File', category: 'Workspace', tab: 'ide' },
  { id: 'IdeSearchText', label: 'Search Workspace Text', category: 'Workspace', tab: 'ide' },
  { id: 'IdeShowCommands', label: 'Show IDE Commands', category: 'Workspace', tab: 'ide' },
  { id: 'OpenPlanView', label: 'Open Plan View', category: 'Session', tab: 'sessions' },
  { id: 'ExitPlanMode', label: 'Exit Plan Mode', category: 'Session' },
  { id: 'OpenSwarmBoard', label: 'Open Swarm Board', category: 'Swarm', tab: 'swarm' },
  { id: 'OpenWorkflowCanvas', label: 'Open Workflow Canvas', category: 'Workflows', tab: 'workflows' },
  { id: 'OpenMcpAppsHost', label: 'Open MCP Apps Host', category: 'MCP', tab: 'mcp-apps' },
  { id: 'OpenPocketStudio', label: 'Open Pocket Studio', category: 'Pocket', tab: 'pocket' },

  // Voice Input (8)
  { id: 'SessionPushToTalk', label: 'Push To Talk (Silero VAD)', category: 'Voice' },
  { id: 'RecordVoicePrompt', label: 'Record Voice Prompt', category: 'Voice' },
  { id: 'VoiceToggleMute', label: 'Toggle Voice Mute', category: 'Voice' },
  { id: 'VoiceSelectAsrModel', label: 'Select Local ASR Model', category: 'Voice' },
  { id: 'VoiceSelectTtsModel', label: 'Select Local TTS Model', category: 'Voice' },
  { id: 'VoiceTestLoopback', label: 'Test Voice Loopback', category: 'Voice' },
  { id: 'VoiceStopPlayback', label: 'Stop TTS Playback', category: 'Voice' },
  { id: 'VoiceOpenSettings', label: 'Open Voice Settings', category: 'Voice', tab: 'providers' },

  // Code Review & PR Digest (18)
  { id: 'SubmitReview', label: 'Submit PR Review', category: 'Dev', tab: 'dev-mode' },
  { id: 'ReviewApprove', label: 'Approve PR', category: 'Dev', tab: 'dev-mode' },
  { id: 'ReviewRequestChanges', label: 'Request PR Changes', category: 'Dev', tab: 'dev-mode' },
  { id: 'ReviewMerge', label: 'Merge PR', category: 'Dev', tab: 'dev-mode' },
  { id: 'ReviewAddMention', label: 'Add PR Review Mention', category: 'Dev', tab: 'dev-mode' },
  { id: 'ReviewNewChatMention', label: 'New Chat From PR Mention', category: 'Dev', tab: 'dev-mode' },
  { id: 'DigestToggleAgent', label: 'Toggle PR Digest Agent', category: 'Dev', tab: 'dev-mode' },
  { id: 'DigestNextPR', label: 'Next PR In Digest', category: 'Dev', tab: 'dev-mode' },
  { id: 'DigestPrevPR', label: 'Previous PR In Digest', category: 'Dev', tab: 'dev-mode' },
  { id: 'DigestApprovePR', label: 'Approve Digest PR', category: 'Dev', tab: 'dev-mode' },
  { id: 'DigestMergePR', label: 'Merge Digest PR', category: 'Dev', tab: 'dev-mode' },
  { id: 'DevRunPrePushScan', label: 'Run Pre-Push Security Scan', category: 'Dev', tab: 'dev-mode' },
  { id: 'DevRunSloplint', label: 'Run Sloplint Quality Gate', category: 'Dev', tab: 'dev-mode' },
  { id: 'DevCreateWorktree', label: 'Create Dev Git Worktree', category: 'Dev', tab: 'dev-mode' },
  { id: 'DevOpenProjectMap', label: 'Open Project Architecture Map', category: 'Dev', tab: 'dev-mode' },
  { id: 'DevAdvanceStage', label: 'Advance SDLC Framework Stage', category: 'Dev', tab: 'dev-mode' },
  { id: 'DevPickupTicket', label: 'Pick Up Jira Ticket', category: 'Dev', tab: 'dev-mode' },
  { id: 'DevFreshEyesReview', label: 'Run Fresh Eyes PR Review', category: 'Dev', tab: 'dev-mode' },

  // Wiki, Codemaps & Knowledge (14)
  { id: 'ToggleKnowledgeSuggestions', label: 'Toggle Knowledge Suggestions', category: 'Knowledge' },
  { id: 'ToggleWikiSearch', label: 'Toggle Wiki Search', category: 'Knowledge' },
  { id: 'ToggleContextMapSearch', label: 'Toggle Context Map Search', category: 'Knowledge' },
  { id: 'FocusWikiSearch', label: 'Focus Wiki Search', category: 'Knowledge' },
  { id: 'OpenWikiSettings', label: 'Open Wiki Settings', category: 'Knowledge' },
  { id: 'KnowledgeProposeFact', label: 'Propose Knowledge Fact', category: 'Knowledge' },
  { id: 'KnowledgeListDisputes', label: 'List Fact Disputes', category: 'Knowledge' },
  { id: 'MemorySearch', label: 'Search Hybrid Memory', category: 'Knowledge' },
  { id: 'MemoryWriteFact', label: 'Write Memory Fact', category: 'Knowledge' },
  { id: 'MemoryDreamNow', label: 'Run Dream Consolidation Cycle', category: 'Knowledge' },
  { id: 'SkillsCrystallize', label: 'Crystallize Skill From Mission', category: 'Skills' },
  { id: 'SkillsLearnBinder', label: 'Learn Zero-LLM Skill Binder', category: 'Skills' },
  { id: 'SkillsOpenFoundry', label: 'Open Show-Once Skill Foundry', category: 'Skills' },
  { id: 'SkillsListCatalog', label: 'List 267 Plugin Catalog', category: 'Skills' },

  // Design / Browser Element Picker & CUA (14)
  { id: 'ToggleElementPicker', label: 'Toggle Browser Element Picker', category: 'Browser' },
  { id: 'DesignUndo', label: 'Design Undo', category: 'Browser' },
  { id: 'DesignRedo', label: 'Design Redo', category: 'Browser' },
  { id: 'StageQuoteCaption', label: 'Stage Quote Caption', category: 'Browser' },
  { id: 'BrowserOpenTab', label: 'Open Managed Browser Tab', category: 'Browser' },
  { id: 'BrowserSnapshot', label: 'Capture Accessibility Snapshot', category: 'Browser' },
  { id: 'BrowserPreviewProxy', label: 'Start Browser Preview Proxy', category: 'Browser' },
  { id: 'BrowserSubmitSecret', label: 'Inject Vault Secret (Origin Verified)', category: 'Browser' },
  { id: 'CuaCaptureScreen', label: 'Capture Screen (CUA)', category: 'CUA' },
  { id: 'CuaListSources', label: 'List Capture Sources', category: 'CUA' },
  { id: 'RemoteDesktopStart', label: 'Start Remote Desktop Stream', category: 'CUA' },
  { id: 'ScreenAskLaunch', label: 'Launch Screen Ask Overlay', category: 'CUA' },
  { id: 'DynamicIslandToggle', label: 'Toggle Dynamic Island HUD', category: 'CUA' },
  { id: 'ThemeToggle', label: 'Toggle Dark / Light Theme', category: 'Navigation' },

  // Boards, Tickets, Findings, Bots, Billing & Replay (43)
  { id: 'BoardsNewTicket', label: 'New Board Ticket', category: 'Boards' },
  { id: 'BoardsAssignTicket', label: 'Assign Board Ticket', category: 'Boards' },
  { id: 'BotsRailJump', label: 'Jump To Bots Rail', category: 'Agents' },
  { id: 'ToggleNotificationInbox', label: 'Toggle Notification Inbox', category: 'Boards' },
  { id: 'ToggleFindingsPanel', label: 'Toggle Findings Panel', category: 'Findings' },
  { id: 'FindingAssign', label: 'Assign Finding', category: 'Findings' },
  { id: 'FindingDismiss', label: 'Dismiss Finding', category: 'Findings' },
  { id: 'FindingAcknowledgeAll', label: 'Acknowledge All Findings', category: 'Findings' },
  { id: 'BillingTagsOpen', label: 'Open Billing Tags', category: 'Billing' },
  { id: 'BillingTagsAdd', label: 'Add Billing Tag', category: 'Billing' },
  { id: 'BillingTagsFilter', label: 'Filter By Billing Tag', category: 'Billing' },
  { id: 'MembersInvite', label: 'Invite Team Member', category: 'Team' },
  { id: 'MembersManage', label: 'Manage Team Members', category: 'Team' },
  { id: 'MembersRoles', label: 'Configure Member Roles', category: 'Team' },
  { id: 'ReplayTogglePlay', label: 'Replay Toggle Play/Pause', category: 'Replay' },
  { id: 'ReplayStepBack', label: 'Replay Step Back', category: 'Replay' },
  { id: 'ReplayStepForward', label: 'Replay Step Forward', category: 'Replay' },
  { id: 'ReplayJumpStart', label: 'Replay Jump To Start', category: 'Replay' },
  { id: 'ReplayJumpEnd', label: 'Replay Jump To End', category: 'Replay' },
  { id: 'MissionCreate', label: 'Create Mission', category: 'Missions', tab: 'scott-os' },
  { id: 'MissionVerifyReceipt', label: 'Verify Mission Receipt', category: 'Proof', tab: 'proof' },
  { id: 'LedgerVerifyChain', label: 'Verify Ed25519 Ledger Chain', category: 'Proof', tab: 'proof' },
  { id: 'SelftestRun', label: 'Run Subsystem Selftest', category: 'Proof', tab: 'proof' },
  { id: 'ContinuityBrainDump', label: 'Export Signed Brain Dump', category: 'Proof', tab: 'proof' },
  { id: 'ContinuitySnapshot', label: 'Export Carbon X Organism Snapshot', category: 'Proof', tab: 'proof' },
  { id: 'ProvidersRefresh', label: 'Refresh Model Router & Providers', category: 'Providers', tab: 'providers' },
  { id: 'ProvidersTogglePrivate', label: 'Toggle Strict Local-Only Mode', category: 'Providers', tab: 'providers' },
  { id: 'VaultOpenConsole', label: 'Open Sealed Credential Vault', category: 'Providers', tab: 'providers' },
  { id: 'PolicyInspect', label: 'Inspect Enterprise Policy', category: 'Providers', tab: 'providers' },
  { id: 'McpGrantsList', label: 'List Scoped MCP Grants', category: 'MCP', tab: 'mcp-apps' },
  { id: 'McpOAuthStart', label: 'Start MCP OAuth2+PKCE Flow', category: 'MCP', tab: 'mcp-apps' },
  { id: 'CrmOpenCustomers', label: 'Open CRM Customers', category: 'CRM', tab: 'crm-mail' },
  { id: 'CrmReviewProposals', label: 'Review CRM Proposals', category: 'CRM', tab: 'crm-mail' },
  { id: 'EmailOpenInbox', label: 'Open Bot Email Inbox', category: 'CRM', tab: 'crm-mail' },
  { id: 'ChannelsPostMessage', label: 'Post To Channel', category: 'Channels', tab: 'crm-mail' },
  { id: 'PocketCreateQuiz', label: 'Create Quizmaster Pocket App', category: 'Pocket', tab: 'pocket' },
  { id: 'PocketCreateSplit', label: 'Create Split Pocket App', category: 'Pocket', tab: 'pocket' },
  { id: 'PocketCreateWall', label: 'Create Photo Wall Pocket App', category: 'Pocket', tab: 'pocket' },
  { id: 'LifeIngestIcs', label: 'Ingest Life .ics / .vcf', category: 'Life' },
  { id: 'ZombieScanThreads', label: 'Scan Zombie Follow-ups', category: 'Zombie' },
  { id: 'SitesPublishBundle', label: 'Publish Static Hosted Site', category: 'Sites' },
  { id: 'TeamSyncSnapshot', label: 'SyncHub Snapshot', category: 'Team' },
  { id: 'SwarmApplyTeamPack', label: 'Apply Kwant Team Pack', category: 'Swarm', tab: 'swarm' },
]);

export function mountQuickInputPalette(container, { commands = COMMANDS, onExecute } = {}) {
  let open = false;
  let filter = '';

  const render = () => {
    if (!open) {
      container.innerHTML = '';
      return;
    }
    const q = filter.toLowerCase();
    const matches = commands.filter((c) => !q || c.id.toLowerCase().includes(q) || c.label.toLowerCase().includes(q) || c.category.toLowerCase().includes(q));
    container.innerHTML = `
      <div class="palette-backdrop" id="palette-backdrop">
        <div class="palette-modal">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
            <strong>Command Palette (${commands.length} commands)</strong>
            <button id="palette-close" class="btn-secondary">Esc</button>
          </div>
          <input id="palette-search" type="text" value="${filter.replace(/"/g, '&quot;')}" placeholder="Type a command or category..." style="width:100%">
          <div class="palette-list">
            ${matches.slice(0, 60).map((c) => `
              <div class="palette-item" data-cmd="${c.id}">
                <span><strong>${c.label}</strong> <small style="color:var(--color-muted)">(${c.id})</small></span>
                <span class="badge">${c.category}</span>
              </div>
            `).join('') || '<div style="padding:10px;color:var(--color-muted)">No matching commands</div>'}
          </div>
        </div>
      </div>
    `;
    const input = container.querySelector('#palette-search');
    input?.focus();
    input?.setSelectionRange(input.value.length, input.value.length);
    input?.addEventListener('input', (e) => { filter = e.target.value; render(); });
    container.querySelector('#palette-close')?.addEventListener('click', () => { open = false; render(); });
    container.querySelector('#palette-backdrop')?.addEventListener('click', (e) => {
      if (e.target.id === 'palette-backdrop') { open = false; render(); }
    });
    container.querySelectorAll('.palette-item').forEach((el) => {
      el.addEventListener('click', () => {
        const cmd = commands.find((c) => c.id === el.dataset.cmd);
        open = false;
        render();
        if (cmd) onExecute?.(cmd);
      });
    });
  };

  return {
    commands,
    open: () => { open = true; filter = ''; render(); },
    close: () => { open = false; render(); },
    toggle: () => { open = !open; render(); },
  };
}
