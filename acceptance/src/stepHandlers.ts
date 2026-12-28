import { PlaywrightDriver } from "./playwrightDriver.js";
import type { AcceptanceLifecycle, StepHandler } from "./runtime.js";
import { addProjectDialogHandlers } from "./steps/addProjectDialog.js";
import { answerMessagesHandlers } from "./steps/answerMessages.js";
import { askContextHandlers } from "./steps/askContext.js";
import { assistantDiagramsHandlers } from "./steps/assistantDiagrams.js";
import { backgroundTasksHandlers } from "./steps/backgroundTasks.js";
import { browserPlaceHandlers } from "./steps/browserPlace.js";
import { browserPlayerHandlers } from "./steps/browserPlayer.js";
import { browserStandInsHandlers } from "./steps/browserStandIns.js";
import { browserStatePagesHandlers } from "./steps/browserStatePages.js";
import { browserViewHandlers } from "./steps/browserView.js";
import { browserVisitHandlers } from "./steps/browserVisits.js";
import { claudeSettingsHandlers } from "./steps/claudeSettings.js";
import { codexAsyncQuestionHandlers } from "./steps/codexAsyncQuestion.js";
import { composerHandlers } from "./steps/composer.js";
import { composerAccountsHandlers } from "./steps/composerAccounts.js";
import { composerContextWarningHandlers } from "./steps/composerContextWarning.js";
import { composerEffortHandlers } from "./steps/composerEffort.js";
import { composerFieldWidthHandlers } from "./steps/composerFieldWidth.js";
import { composerFilesHandlers } from "./steps/composerFiles.js";
import { composerFinalDesignHandlers } from "./steps/composerFinalDesign.js";
import { composerImageDropAndViewHandlers } from "./steps/composerImageDropAndView.js";
import { composerLiveStatusHandlers } from "./steps/composerLiveStatus.js";
import { composerPickerHandlers } from "./steps/composerPicker.js";
import { composerSendAtResetHandlers } from "./steps/composerSendAtReset.js";
import { composerSetGoalHandlers } from "./steps/composerSetGoal.js";
import { composerWordsHandlers } from "./steps/composerWords.js";
import { crossProjectAsksHandlers } from "./steps/crossProjectAsks.js";
import { cursorAuthHandlers } from "./steps/cursorAuth.js";
import { cursorForkHandlers } from "./steps/cursorFork.js";
import { cursorModelParametersHandlers } from "./steps/cursorModelParameters.js";
import { cursorQuestionHandlers } from "./steps/cursorQuestion.js";
import { cursorSkillsHandlers } from "./steps/cursorSkills.js";
import { cursorSteerHandlers } from "./steps/cursorSteer.js";
import { cursorSubagentsHandlers } from "./steps/cursorSubagents.js";
import { cursorToolsHandlers } from "./steps/cursorTools.js";
import { cursorTurnHandlers } from "./steps/cursorTurn.js";
import { cursorUsageHandlers } from "./steps/cursorUsage.js";
import { cursorUsageErrorsHandlers } from "./steps/cursorUsageErrors.js";
import { draftAttachmentFailureHandlers } from "./steps/draftAttachmentFailures.js";
import { duo27UnfoldedLandscapeHandlers } from "./steps/duo27UnfoldedLandscape.js";
import { duo27UnfoldedPortraitHandlers } from "./steps/duo27UnfoldedPortrait.js";
import { duoAlertsHandlers } from "./steps/duoAlerts.js";
import { duoFoldedChipsHandlers } from "./steps/duoFoldedChips.js";
import { duoFoldedKeyboardHandlers } from "./steps/duoFoldedKeyboard.js";
import { duoFoldedPortraitHandlers } from "./steps/duoFoldedPortrait.js";
import { duoPoseHandlers } from "./steps/duoPose.js";
import { duoUnfoldedPortraitHandlers } from "./steps/duoUnfoldedPortrait.js";
import { firstRunProjectsHandlers } from "./steps/firstRunProjects.js";
import { forkIntoProjectHandlers } from "./steps/forkIntoProject.js";
import { harnessHandlers } from "./steps/harness.js";
import { headerTapOnLiftHandlers } from "./steps/headerTapOnLift.js";
import { headMoveHandlers } from "./steps/headMove.js";
import { headMovesHandlers } from "./steps/headMoves.js";
import { htmlPagesHandlers } from "./steps/htmlPages.js";
import { htmlPagesSettingsHandlers } from "./steps/htmlPagesSettings.js";
import { launchingRowsHandlers } from "./steps/launchingRows.js";
import { launchRailHandlers } from "./steps/launchRail.js";
import { mockAppHandlers } from "./steps/mockApp.js";
import { modelDriftHandlers } from "./steps/modelDrift.js";
import { openAsksWhereHandlers } from "./steps/openAsksWhere.js";
import { opencodeConnectionBannerHandlers } from "./steps/opencodeConnectionBanner.js";
import { pendingInputTrayHandlers } from "./steps/pendingInputTray.js";
import { phoneToastsHandlers } from "./steps/phoneToasts.js";
import { projectTreeHandlers } from "./steps/projectTree.js";
import { providerInstancesHandlers } from "./steps/providerInstances.js";
import { providerSettingsHandlers } from "./steps/providerSettings.js";
import { questionDockHandlers } from "./steps/questionDock.js";
import { reviewCommentHandlers } from "./steps/reviewComments.js";
import { rightPaneHandlers } from "./steps/rightPane.js";
import { serverClockHandlers } from "./steps/serverClock.js";
import { serversHandlers } from "./steps/servers.js";
import { sessionActivityHandlers } from "./steps/sessionActivity.js";
import { sessionAutoSettleHandlers } from "./steps/sessionAutoSettle.js";
import { sessionDiffHandlers } from "./steps/sessionDiff.js";
import { sessionGoalHandlers } from "./steps/sessionGoal.js";
import { sessionGoalDetailsHandlers } from "./steps/sessionGoalDetails.js";
import { sessionModeDefaultHandlers } from "./steps/sessionModeDefault.js";
import { sessionPresentationHandlers } from "./steps/sessionPresentation.js";
import { sessionRowsHandlers } from "./steps/sessionRows.js";
import { sessionSheetSnoozeHandlers } from "./steps/sessionSheetSnooze.js";
import { sessionSheetsHandlers } from "./steps/sessionSheets.js";
import { sessionSkillsHandlers } from "./steps/sessionSkills.js";
import { settingsGeneralHandlers } from "./steps/settingsGeneral.js";
import { settingsSurfacingHandlers } from "./steps/settingsSurfacing.js";
import { settleConfirmHandlers } from "./steps/settleConfirm.js";
import { sideThreadsHandlers } from "./steps/sideThreads.js";
import { silenceNoticeHandlers } from "./steps/silenceNotice.js";
import { stuckStopHandlers } from "./steps/stuckStop.js";
import { surfacingCardHandlers } from "./steps/surfacingCard.js";
import { surfacingMarksHandlers } from "./steps/surfacingMarks.js";
import { surfacingMinimiseHandlers } from "./steps/surfacingMinimise.js";
import { surfacingRecapHandlers } from "./steps/surfacingRecap.js";
import { surfacingReplyHandlers } from "./steps/surfacingReply.js";
import { surfacingSwitchesHandlers } from "./steps/surfacingSwitches.js";
import { surfacingTuningHandlers } from "./steps/surfacingTuning.js";
import { taskDrillInHandlers } from "./steps/taskDrillIn.js";
import { terminalKeysHandlers } from "./steps/terminalKeys.js";
import { terminalSettingsHandlers } from "./steps/terminalSettings.js";
import { themeMenuHandlers } from "./steps/themeMenu.js";
import { titleGenerationSettingsHandlers } from "./steps/titleGenerationSettings.js";
import { toolDiffHandlers } from "./steps/toolDiff.js";
import { toolLiveTimerHandlers } from "./steps/toolLiveTimer.js";
import { toolRowsEndedByRunHandlers } from "./steps/toolRowsEndedByRun.js";
import { transcriptFeedHandlers } from "./steps/transcriptFeed.js";
import { turnActivityHandlers } from "./steps/turnActivity.js";
import { turnActivityShowHandlers } from "./steps/turnActivityShow.js";
import { turnActivitySkillsHandlers } from "./steps/turnActivitySkills.js";
import { turnHoverHandlers } from "./steps/turnHover.js";
import { turnOpeningHandlers } from "./steps/turnOpening.js";
import { turnPanelHandlers } from "./steps/turnPanel.js";
import { turnQaHandlers } from "./steps/turnQa.js";
import { turnStickyHandlers } from "./steps/turnSticky.js";
import { turnStripHandlers } from "./steps/turnStrip.js";
import { turnTasksHandlers } from "./steps/turnTasks.js";
import { turnUsageHandlers } from "./steps/turnUsage.js";
import { usageFooterMeterHandlers } from "./steps/usageFooterMeter.js";
import { usageLimitStripHandlers } from "./steps/usageLimitStrip.js";
import { usageSettingsHandlers } from "./steps/usageSettings.js";
import { usageWarningStripHandlers } from "./steps/usageWarningStrip.js";
import { userAvatarHandlers } from "./steps/userAvatar.js";
import { visualHandlers } from "./steps/visual.js";
import { whyBusyHandlers } from "./steps/whyBusy.js";
import { worktreeCleanupSettingsHandlers } from "./steps/worktreeCleanupSettings.js";
import { worktreeClosureHandlers } from "./steps/worktreeClosure.js";

const driver = new PlaywrightDriver();

export const conduitVisualHandlers: StepHandler[] = [
	...headerTapOnLiftHandlers,
	...htmlPagesSettingsHandlers,
	...addProjectDialogHandlers,
	...firstRunProjectsHandlers,
	...draftAttachmentFailureHandlers,
	...sessionPresentationHandlers,
	...sessionSheetsHandlers,
	...sessionSheetSnoozeHandlers,
	...sessionAutoSettleHandlers,
	...settleConfirmHandlers,
	...phoneToastsHandlers,
	...duoPoseHandlers,
	...duoUnfoldedPortraitHandlers,
	...duoFoldedKeyboardHandlers,
	...duoFoldedPortraitHandlers,
	...duoAlertsHandlers,
	...duoFoldedChipsHandlers,
	...duo27UnfoldedPortraitHandlers,
	...duo27UnfoldedLandscapeHandlers,
	...sessionRowsHandlers,
	...projectTreeHandlers,
	...crossProjectAsksHandlers,
	...forkIntoProjectHandlers,
	...rightPaneHandlers,
	...serversHandlers,
	...browserViewHandlers,
	...browserPlaceHandlers,
	...browserVisitHandlers,
	...browserStatePagesHandlers,
	...browserStandInsHandlers,
	...browserPlayerHandlers,
	...sessionDiffHandlers,
	...toolDiffHandlers,
	...reviewCommentHandlers,
	...sessionModeDefaultHandlers,
	...backgroundTasksHandlers,
	...stuckStopHandlers,
	...launchingRowsHandlers,
	...turnTasksHandlers,
	...launchRailHandlers,
	...toolRowsEndedByRunHandlers,
	...toolLiveTimerHandlers,
	...serverClockHandlers,
	...htmlPagesHandlers,
	...taskDrillInHandlers,
	...terminalKeysHandlers,
	...terminalSettingsHandlers,
	...themeMenuHandlers,
	...titleGenerationSettingsHandlers,
	...sideThreadsHandlers,
	...surfacingCardHandlers,
	...turnActivitySkillsHandlers,
	...turnActivityHandlers,
	...turnStripHandlers,
	...turnQaHandlers,
	...answerMessagesHandlers,
	...turnActivityShowHandlers,
	...turnPanelHandlers,
	...turnStickyHandlers,
	...turnUsageHandlers,
	...turnHoverHandlers,
	...turnOpeningHandlers,
	...silenceNoticeHandlers,
	...worktreeClosureHandlers,
	...surfacingMarksHandlers,
	...surfacingMinimiseHandlers,
	...surfacingRecapHandlers,
	...surfacingSwitchesHandlers,
	...surfacingReplyHandlers,
	...askContextHandlers,
	...surfacingTuningHandlers,
	...sessionGoalDetailsHandlers,
	...sessionGoalHandlers,
	...sessionSkillsHandlers,
	...mockAppHandlers,
	...modelDriftHandlers,
	...usageLimitStripHandlers,
	...usageFooterMeterHandlers,
	...usageSettingsHandlers,
	...usageWarningStripHandlers,
	...composerSendAtResetHandlers,
	...cursorModelParametersHandlers,
	...cursorQuestionHandlers,
	...questionDockHandlers,
	...codexAsyncQuestionHandlers,
	...cursorSkillsHandlers,
	...cursorSteerHandlers,
	...cursorTurnHandlers,
	...cursorForkHandlers,
	...cursorAuthHandlers,
	...cursorToolsHandlers,
	...cursorSubagentsHandlers,
	...cursorUsageErrorsHandlers,
	...cursorUsageHandlers,
	...openAsksWhereHandlers,
	...opencodeConnectionBannerHandlers,
	// Before composer: its "the transcript shows (.*)" would swallow the
	// feed's more specific "the transcript shows a loading skeleton".
	...transcriptFeedHandlers,
	...composerFieldWidthHandlers,
	...composerFilesHandlers,
	...composerImageDropAndViewHandlers,
	...assistantDiagramsHandlers,
	...composerFinalDesignHandlers,
	...composerLiveStatusHandlers,
	...pendingInputTrayHandlers,
	...headMoveHandlers,
	...headMovesHandlers,
	...sessionActivityHandlers,
	...whyBusyHandlers,
	...composerPickerHandlers,
	...composerAccountsHandlers,
	...composerWordsHandlers,
	...composerContextWarningHandlers,
	...settingsGeneralHandlers,
	...userAvatarHandlers,
	...settingsSurfacingHandlers,
	...worktreeCleanupSettingsHandlers,
	...composerHandlers,
	...composerEffortHandlers,
	...composerSetGoalHandlers,
	...harnessHandlers,
	...visualHandlers,
	...claudeSettingsHandlers,
	...providerInstancesHandlers,
	...providerSettingsHandlers,
];

export const conduitVisualLifecycle: AcceptanceLifecycle = {
	createWorld: async () => ({
		page: await driver.newExecution(),
		driver,
		artifacts: [],
	}),
	afterScenario: async ({ world, error }) => {
		if (error && world.artifacts.length > 0) {
			process.stderr.write(`Visual artifacts: ${world.artifacts.join(", ")}\n`);
		}
		await world.driver.closeExecution();
	},
	afterFeature: async () => {
		await driver.close();
	},
};
