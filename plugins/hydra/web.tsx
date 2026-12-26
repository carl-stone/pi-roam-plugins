import { Button, CopyButton, Stack, Text } from "@earendil-works/elanor-react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	RowNote,
	type ThingSettingsProps,
	thingPage,
	useAction,
	useMe,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { MachineSettingsExtras } from "@earendil-works/pi-roam/v1/web/environments";
import { useEffect, useRef, useState } from "react";
import { Hydra } from "./contract.ts";
import { HydraIcon } from "./icon.tsx";
import { messages } from "./messages.ts";

function Status({ held }: ThingSettingsProps<typeof Hydra, readonly ["status", "paired"]>) {
	const { t } = useMessages(messages);
	return <Text>{!held.data.paired ? t("waiting") : held.data.status === "ready" ? t("ready") : t("offline")}</Text>;
}
function Settings({ thing, held, workspace, readOnly }: ThingSettingsProps<typeof Hydra, readonly ["paired"]>) {
	const me = useMe();
	const { t } = useMessages(messages);
	const pair = held.can.pair;
	const action = useAction(pair);
	const copy = useRef<HTMLButtonElement>(null);
	const moveFocus = useRef(false);
	const [command, set] = useState<{ machine: string; line: string } | undefined>();
	useEffect(() => {
		if (held.data.paired) {
			set(undefined);
			return;
		}
		if (!command) return;
		if (moveFocus.current) {
			copy.current?.focus();
			moveFocus.current = false;
		}
		const timer = setTimeout(() => set(undefined), 600000);
		return () => clearTimeout(timer);
	}, [command, held.data.paired]);
	return (
		<>
			{!held.data.paired && !readOnly && me?.kind === "person" && me.owner && pair ? (
				<>
					<Stack gap="small">
						<RowNote>{t("instructions")}</RowNote>
						{command?.machine === thing ? (
							<CopyButton ref={copy} copiedLabel={t("copied")} value={() => command.line}>
								{t("copy")}
							</CopyButton>
						) : (
							<Button
								pending={action.pending}
								onClick={(event) => {
									const trigger = event.currentTarget;
									void action.run(async (ctx) => {
										const line = await pair.invite(ctx);
										moveFocus.current = document.activeElement === trigger;
										set({ machine: thing, line });
									});
								}}
							>
								{t("issue")}
							</Button>
						)}
					</Stack>
					<ErrorLine text={action.error} />
				</>
			) : null}
			<MachineSettingsExtras machine={thing} workspace={workspace} readOnly={readOnly} />
		</>
	);
}
export default defineFacet((_host, self) => {
	thingPage(self, Hydra, {
		title: messages.message("title"),
		icon: HydraIcon,
		views: [],
		configuration: true,
		status: { component: Status, read: ["status", "paired"] as const },
		settings: { component: Settings, read: ["paired"] as const },
	});
	self.contribute(Translations, messages.translations);
});
