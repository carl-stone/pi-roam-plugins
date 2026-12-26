import { Button, CopyButton, Stack, Text } from "@earendil-works/elanor-react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import {
	CheckRow,
	ErrorLine,
	InputRow,
	PickRow,
	RowHeading,
	RowList,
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
import { contributeHydraPane } from "./pane-web.tsx";
import { validOrigin } from "./relay.ts";

function Status({ held }: ThingSettingsProps<typeof Hydra, readonly ["status", "paired"]>) {
	const { t } = useMessages(messages);
	return <Text>{!held.data.paired ? t("waiting") : held.data.status === "ready" ? t("ready") : t("offline")}</Text>;
}
type SetupProps = ThingSettingsProps<typeof Hydra, readonly ["paired", "setupMode"]>;

function Settings({ thing, held, workspace, readOnly }: SetupProps) {
	const me = useMe();
	const pair = held.can.pair;
	const mode = held.data.setupMode;
	return (
		<>
			{!held.data.paired && !readOnly && me?.kind === "person" && me.owner && pair && mode ? (
				<Pairing key={`${thing}:${mode}`} mode={mode} pair={pair} />
			) : null}
			<MachineSettingsExtras machine={thing} workspace={workspace} readOnly={readOnly} />
		</>
	);
}

// Setup choices belong to this invitation, not to the person's other machines.
function Pairing({ mode, pair }: { mode: string; pair: NonNullable<SetupProps["held"]["can"]["pair"]> }) {
	const { t } = useMessages(messages);
	const action = useAction(pair);
	const canDiscover = mode === "auto" || mode === "private-auto";
	const [discover, setDiscover] = useState(canDiscover);
	const [choice, choose] = useState<"default" | "custom">("default");
	const [relay, setRelay] = useState("");
	const selected = choice === "custom" ? relay.trim() : "";
	const invalid = choice === "custom" && (!selected.startsWith("https://") || !validOrigin(selected));
	const copy = useRef<HTMLButtonElement>(null);
	const moveFocus = useRef(false);
	const [command, set] = useState<string>();
	useEffect(() => {
		if (!command) return;
		if (moveFocus.current) {
			copy.current?.focus();
			moveFocus.current = false;
		}
		const timer = setTimeout(() => set(undefined), 600000);
		return () => clearTimeout(timer);
	}, [command]);
	if (mode === "unavailable") return <RowNote>{t("unconfigured")}</RowNote>;
	const inherited = mode.startsWith("private") ? t("parentRelay") : t("publicRelay");
	return (
		<Stack gap="small">
			{mode !== "direct" && !command ? (
				<div>
					<RowHeading>{t("connection")}</RowHeading>
					<RowList>
						<PickRow<"default" | "custom">
							label={t("relayLabel")}
							value={choice}
							options={[
								{ value: "default", label: inherited },
								{ value: "custom", label: t("customRelay") },
							]}
							onPick={action.pending ? undefined : choose}
						/>
						{choice === "custom" ? (
							<InputRow
								label={t("relayUrl")}
								value={relay}
								onChange={(v) => {
									if (!action.pending) setRelay(v);
								}}
								placeholder={t("origin")}
							/>
						) : null}
						<CheckRow
							label={t("rendezvous")}
							description={canDiscover ? t("discoveryNote") : t("noDiscovery")}
							checked={discover}
							onChange={canDiscover ? setDiscover : undefined}
							disabled={action.pending || !canDiscover}
						/>
					</RowList>
					{choice === "custom" ? <RowNote>{t("customHint")}</RowNote> : null}
					{invalid && selected ? <ErrorLine text={t("invalidOrigin")} /> : null}
				</div>
			) : null}
			<RowNote>{t("instructions")}</RowNote>
			{command ? (
				<CopyButton ref={copy} copiedLabel={t("copied")} value={() => command}>
					{t("copy")}
				</CopyButton>
			) : (
				<Button
					disabled={invalid}
					pending={action.pending}
					onClick={(event) => {
						const trigger = event.currentTarget;
						void action.run(async (ctx) => {
							const line = await pair.inviteWith({ mode, rendezvous: discover, relay: selected }, ctx);
							moveFocus.current = document.activeElement === trigger;
							set(line);
						});
					}}
				>
					{t("issue")}
				</Button>
			)}
			<ErrorLine text={action.error} />
		</Stack>
	);
}
export default defineFacet((host, self) => {
	contributeHydraPane(host, self);
	thingPage(self, Hydra, {
		title: messages.message("title"),
		icon: HydraIcon,
		views: [],
		configuration: true,
		status: { component: Status, read: ["status", "paired"] as const },
		settings: { component: Settings, read: ["paired", "setupMode"] as const },
	});
	self.contribute(Translations, messages.translations);
});
