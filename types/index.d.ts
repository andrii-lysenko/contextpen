/** A mark of the person's waiting to go to Claude, as the band above the prompt shows it. */
export type PendingMark = {
	id: string;
	n: number;
	reading: string;
	note: string;
	updatedAt: number;
};

declare module "claude-code" {
	interface PluginState {
		contextpen: {
			pending: PendingMark[];
			/** Whether the band's Clear was pressed once and waits a few seconds for the second press. */
			clearArmed: boolean;
		};
	}
}
