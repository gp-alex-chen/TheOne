// Single boundary for Wails-generated bindings. Keeping this import isolated
// lets the rest of the UI remain usable with a mock backend in tests.
export {
  ChooseInstructionFile, PrepareFileInstruction, CancelFileInstruction, SendFileInstruction, ListFileInstructions,
  SaveReviewFeedbackFile,
  LoadReviewState, ListReviewModels, SaveReviewRule, DeleteReviewRule, StartReviewSession, SaveReviewContinuationFile,
  GetReviewHandoff, ChooseReviewArtifact, GetReviewFeedbackView, CaptureReviewReport,
  GetReviewDeleteInfo, DeleteNativeReview, CheckReviewDeletion,
  ExportSessionReference,
  GetAgents, GetOpenSessionRefs, GetShell, ShellInstalled, SetShell, NotifyBeep, SetTaskbarStatus, SetNotificationAttention,
  DebugLog, ListSessionsForProviders, ListHiddenSessionsForProviders, RefreshSessionsForProviders, RenameSession, DeleteSession,
  UnhideSession, AdoptSession, BeginSessionRestore, RestoreSession, EndSessionRestore, StartSession, StartNewAgent, ListAgentProviders, OpenFolder, OpenTerminalPath, TermWrite, TermResize, TermKill,
  GetVersion, GetUsageSummary, GetAccountQuota, GetCodexResetCredits, ConsumeCodexResetCredit, CheckForUpdate, UpdateToLatest,
  LoadPreferences, SetPreference,
  GetNotificationConfig, SetNotificationConfig, GetNotificationStatus, TestNotification,
  ListProjects, ListProjectFavorites, SetProjectFavorite, ChooseProjectDir, AddProject, DeleteProject,
  GetGitStatus, GetGitFileDiff, SaveGitDiffNote,
  GetReviewSkillState, FetchReviewSkillFromGitHub, InstallReviewSkill, UninstallReviewSkill,
} from '../../wailsjs/go/app/App';
