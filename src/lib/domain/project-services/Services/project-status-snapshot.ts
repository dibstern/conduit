import { Context, Effect, Layer } from "effect";

export interface ProjectStatusSnapshot {
	readonly isProcessing: boolean;
}

export interface ProjectStatusSnapshotService {
	readonly getSnapshot: () => ProjectStatusSnapshot;
	readonly setIsProcessing: (isProcessing: boolean) => Effect.Effect<void>;
}

export class ProjectStatusSnapshotTag extends Context.Service<
	ProjectStatusSnapshotTag,
	ProjectStatusSnapshotService
>()("ProjectStatusSnapshot") {}

export const makeProjectStatusSnapshot = (): ProjectStatusSnapshotService => {
	let snapshot: ProjectStatusSnapshot = {
		isProcessing: false,
	};
	return {
		getSnapshot: () => snapshot,
		setIsProcessing: (isProcessing) =>
			Effect.sync(() => {
				snapshot = { ...snapshot, isProcessing };
			}),
	};
};

export const ProjectStatusSnapshotLive = Layer.sync(
	ProjectStatusSnapshotTag,
	makeProjectStatusSnapshot,
);
