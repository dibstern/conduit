import type { BackgroundTask } from "../../shared-types.js";

/**
 * Every listed task under `taskId`, each after its parent. A task hangs from its
 * nearest ancestor that is listed or is `taskId`, so it still nests when its
 * direct parent has left the list, or when `taskId` itself has. Loops end.
 */
export function tasksUnder(
	tasks: readonly BackgroundTask[],
	taskId: string,
): BackgroundTask[] {
	const listed = new Set(tasks.map((task) => task.id));
	const parentOf = (task: BackgroundTask) =>
		[task.parentTaskId, ...(task.ancestorTaskIds ?? [])].find(
			(id) => id !== undefined && (id === taskId || listed.has(id)),
		);
	const visited = new Set([taskId]);
	const under: BackgroundTask[] = [];
	const visit = (id: string): void => {
		for (const task of tasks) {
			if (visited.has(task.id) || parentOf(task) !== id) continue;
			visited.add(task.id);
			under.push(task);
			visit(task.id);
		}
	};
	visit(taskId);
	return under;
}

/** The ids Stop sends for a listed task: its subtree, children before parents. */
export function taskStopIds(
	tasks: readonly BackgroundTask[],
	taskId: string,
): string[] {
	return tasks.some((task) => task.id === taskId)
		? [
				...tasksUnder(tasks, taskId)
					.map((task) => task.id)
					.reverse(),
				taskId,
			]
		: [];
}
