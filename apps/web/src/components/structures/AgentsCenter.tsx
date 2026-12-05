/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import React, { type JSX, type ReactNode, useEffect, useMemo, useState } from "react";
import type { MatrixClient } from "matrix-js-sdk/src/matrix";
import { Button } from "@vector-im/compound-web";

import { watchProofReadiness } from "../../AgentsWriteProof";
import { Action } from "../../dispatcher/actions";
import dis from "../../dispatcher/dispatcher";
import { _t, _td } from "../../languageHandler";
import { UserTab } from "../views/dialogs/UserTab";
import {
    AgentsCenterApi,
    AgentsCenterError,
    type AgentDelegation,
    type AgentDetail,
    type AgentSummary,
} from "../../viewmodels/agents/AgentsCenterApi";
import TabbedView, { Tab, TabLocation } from "./TabbedView";
import styles from "./AgentsCenter.module.css";

function errorMessage(error: Error): string {
    if (error instanceof AgentsCenterError) {
        switch (error.code) {
            case "client_outdated":
                switch (error.signingFailure) {
                    case "no_crypto":
                        return _t("clawdia_center|no_crypto");
                    case "no_device":
                        return _t("clawdia_center|no_device");
                    case "no_signer":
                        return _t("clawdia_center|no_signer");
                    case undefined:
                        return _t("clawdia_openid|client_outdated");
                    default:
                        return _t("clawdia_center|signing_failed");
                }
            case "device_not_verified":
                return _t("clawdia_center|verify_device");
            case "proof_invalid":
                return _t("clawdia_center|proof_invalid");
            case "proof_unavailable":
                return _t("clawdia_center|proof_unavailable");
            case "forbidden":
                return _t("clawdia_center|forbidden");
            case "not_found":
                return _t("clawdia_center|not_found");
            case "read_unavailable":
                return _t("clawdia_center|read_unavailable");
            case "rate_limited":
                return _t("clawdia_center|rate_limited");
        }
    }
    return _t("clawdia_center|load_failed");
}

function date(timestamp: number | null): string | null {
    return timestamp === null ? null : new Date(timestamp).toLocaleString();
}

function value(text: ReactNode): ReactNode {
    return text === null || text === "" ? "—" : text;
}

function fields(items: [string, ReactNode][]): JSX.Element {
    return (
        <dl className={styles.fields}>
            {items.map(([label, field]) => (
                <div key={label}>
                    <dt>{label}</dt>
                    <dd>{value(field)}</dd>
                </div>
            ))}
        </dl>
    );
}

function labeledState(state: string): string {
    switch (state) {
        case "preparing":
            return _t("clawdia_center|preparing");
        case "ready":
            return _t("clawdia_center|ready");
        case "failed":
            return _t("clawdia_center|failed");
        case "awaiting_owner":
            return _t("clawdia_center|awaiting_owner");
        case "approved":
            return _t("clawdia_center|approved");
        case "running":
            return _t("clawdia_center|running");
        case "done":
            return _t("clawdia_center|done");
        case "aborted":
            return _t("clawdia_center|aborted");
        case "refused":
            return _t("clawdia_center|refused");
        default:
            return state;
    }
}

function AgentList({ agents, select }: { agents: AgentSummary[]; select: (id: string) => void }): JSX.Element {
    if (!agents.length) return <p>{_t("clawdia_center|no_agents")}</p>;
    const headings = [
        _t("clawdia_center|name"),
        _t("clawdia_center|owner"),
        _t("clawdia_center|state"),
        _t("clawdia_center|model"),
        _t("clawdia_center|factory"),
        _t("clawdia_center|created_by"),
        _t("clawdia_center|active_delegations"),
    ];
    return (
        <div className={styles.tableWrapper}>
            <table className={styles.table}>
                <thead>
                    <tr>
                        {headings.map((heading) => (
                            <th scope="col" key={heading}>
                                {heading}
                            </th>
                        ))}
                    </tr>
                </thead>
                <tbody>
                    {agents.map((agent) => (
                        <tr key={agent.id}>
                            <th scope="row">
                                <Button kind="tertiary" onClick={() => select(agent.id)}>
                                    {agent.name}
                                </Button>
                            </th>
                            <td>{agent.owner}</td>
                            <td>{labeledState(agent.status)}</td>
                            <td>{value(agent.model)}</td>
                            <td>{value(agent.factory)}</td>
                            <td>{value(agent.createdBy)}</td>
                            <td>{agent.activeDelegations}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}

function DelegationRow({
    child,
    showStartInSummary,
}: {
    child: AgentDelegation;
    showStartInSummary?: boolean;
}): JSX.Element {
    const startedAt = date(child.createdAt);
    return (
        <details className={styles.delegation}>
            <summary>
                {child.role} · {child.station} · {labeledState(child.state)}
                {showStartInSummary && child.createdAt !== null && (
                    <>
                        {" · "}
                        {_t("clawdia_center|started")}{" "}
                        <time dateTime={new Date(child.createdAt).toISOString()}>{startedAt}</time>
                    </>
                )}
            </summary>
            {fields([
                [_t("clawdia_center|tier"), child.tier],
                [
                    _t("clawdia_center|waiting"),
                    child.waitingForApproval ? _t("clawdia_center|yes") : _t("clawdia_center|no"),
                ],
                [_t("clawdia_center|started"), startedAt],
                [_t("clawdia_center|finished"), date(child.finishedAt)],
                [_t("clawdia_center|preview"), child.preview],
            ])}
            {child.task !== null && (
                <>
                    <h3>{_t("clawdia_center|task")}</h3>
                    <pre>{child.task}</pre>
                </>
            )}
        </details>
    );
}

function Delegations({ api, id }: { api: AgentsCenterApi; id: string }): JSX.Element {
    const [rows, setRows] = useState<AgentDelegation[]>();
    const [failure, setFailure] = useState<Error>();
    const [attempt, setAttempt] = useState(0);
    const [cutoff] = useState(() => Date.now() - 30 * 86_400_000);
    useEffect(() => {
        const controller = new AbortController();
        void api.delegations(id, controller.signal).then(
            (result) => {
                if (!controller.signal.aborted) setRows(result);
            },
            (error: Error) => {
                if (!controller.signal.aborted) setFailure(error);
            },
        );
        return () => controller.abort();
    }, [api, id, attempt]);
    if (failure)
        return (
            <Failure
                error={failure}
                retry={() => {
                    setFailure(undefined);
                    setAttempt(attempt + 1);
                }}
            />
        );
    if (!rows) return <p role="status">{_t("clawdia_center|loading")}</p>;
    if (!rows.length) return <p>{_t("clawdia_center|no_delegations")}</p>;
    const recent: AgentDelegation[] = [];
    const legacy: AgentDelegation[] = [];
    const withoutFinish: AgentDelegation[] = [];
    const history = new Map<string, AgentDelegation[]>();
    const formatter = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" });
    for (const child of rows) {
        if (child.createdAt === null && child.finishedAt === null) {
            legacy.push(child);
        } else if (child.finishedAt === null) {
            if (["awaiting_owner", "approved", "running"].includes(child.state)) recent.push(child);
            else withoutFinish.push(child);
        } else if (child.finishedAt >= cutoff) {
            recent.push(child);
        } else {
            const period = formatter.format(child.finishedAt);
            const group = history.get(period) ?? [];
            group.push(child);
            history.set(period, group);
        }
    }
    const groups: [label: string, children: AgentDelegation[], showStartInSummary?: boolean][] = [...history];
    if (legacy.length) groups.push([_t("clawdia_center|before_dates"), legacy]);
    if (withoutFinish.length) {
        withoutFinish.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
        groups.push([_t("clawdia_center|no_finish_date"), withoutFinish, true]);
    }
    return (
        <div>
            {recent.map((child) => (
                <DelegationRow child={child} key={child.id} />
            ))}
            {groups.map(([period, children, showStartInSummary]) => (
                <details key={period}>
                    <summary>
                        {period} ({children.length})
                    </summary>
                    {children.map((child) => (
                        <DelegationRow child={child} key={child.id} showStartInSummary={showStartInSummary} />
                    ))}
                </details>
            ))}
        </div>
    );
}

type Section = "general" | "model" | "factory" | "delegations";

function AgentRecord({ api, detail }: { api: AgentsCenterApi; detail: AgentDetail }): JSX.Element {
    const [tab, setTab] = useState<Section>("general");
    const { model, factory } = detail;
    return (
        <TabbedView<Section>
            tabLocation={TabLocation.TOP}
            activeTabId={tab}
            onChange={setTab}
            tabs={[
                new Tab(
                    "general",
                    _td("clawdia_center|general"),
                    null,
                    fields([
                        [_t("clawdia_center|description"), detail.description],
                        [_t("clawdia_center|owner"), detail.owner],
                        [_t("clawdia_center|state"), labeledState(detail.status)],
                        [_t("clawdia_center|created_at"), date(detail.createdAt)],
                        [_t("clawdia_center|created_by"), detail.createdBy],
                    ]),
                ),
                new Tab(
                    "model",
                    _td("clawdia_center|model_account"),
                    null,
                    model ? (
                        fields([
                            [_t("clawdia_center|provider"), model.provider],
                            [_t("clawdia_center|model"), model.coordinator],
                            [_t("clawdia_center|model_tiers"), fields(Object.entries(model.tiers))],
                            [_t("clawdia_center|authentication"), model.authMode],
                            [_t("clawdia_center|account"), model.accountLabel || _t("clawdia_center|not_provided")],
                            [
                                _t("clawdia_center|observed_models"),
                                model.used.length ? (
                                    <ul key="observed-models">
                                        {model.used.map(({ day, provider, model }) => (
                                            <li key={JSON.stringify([day, provider, model])}>
                                                <time dateTime={day}>
                                                    {new Date(day).toLocaleDateString(undefined, { timeZone: "UTC" })}
                                                </time>
                                                {" · "}
                                                {provider} / {model}
                                            </li>
                                        ))}
                                    </ul>
                                ) : null,
                            ],
                        ])
                    ) : (
                        <p key="no-model">{_t("clawdia_center|no_model")}</p>
                    ),
                ),
                new Tab(
                    "factory",
                    _td("clawdia_center|factory"),
                    null,
                    factory ? (
                        fields([
                            [_t("clawdia_center|factory"), factory.id],
                            [_t("clawdia_center|manifest_hash"), <code key="hash">{factory.hash}</code>],
                            [
                                _t("clawdia_center|manifests"),
                                <ul key="manifests">
                                    {factory.manifests.map((file) => (
                                        <li key={file}>{file}</li>
                                    ))}
                                </ul>,
                            ],
                        ])
                    ) : (
                        <p key="no-factory">{_t("clawdia_center|no_factory")}</p>
                    ),
                ),
                new Tab(
                    "delegations",
                    _td("clawdia_center|delegations"),
                    null,
                    <Delegations key={detail.id} api={api} id={detail.id} />,
                ),
            ]}
        />
    );
}

function Failure({
    error,
    retry,
    verified = false,
}: {
    error: Error;
    retry: () => void;
    verified?: boolean;
}): JSX.Element {
    const verify = error instanceof AgentsCenterError && error.code === "device_not_verified";
    return (
        <div>
            <p role="alert">{verified && verify ? _t("clawdia_center|verification_ready") : errorMessage(error)}</p>
            {verify && !verified && (
                <Button
                    kind="secondary"
                    onClick={() =>
                        dis.dispatch({
                            action: Action.ViewUserSettings,
                            initialTabId: UserTab.SessionManager,
                        })
                    }
                >
                    {_t("clawdia_center|manage_devices")}
                </Button>
            )}
            <Button kind="tertiary" onClick={retry}>
                {_t("clawdia_center|retry")}
            </Button>
        </div>
    );
}

export default function AgentsCenter({ client }: { client: MatrixClient }): JSX.Element {
    const api = useMemo(() => new AgentsCenterApi(client), [client]);
    const [agents, setAgents] = useState<AgentSummary[]>();
    const [selected, select] = useState<string>();
    const [detail, setDetail] = useState<AgentDetail>();
    const [error, setError] = useState<Error>();
    const [attempt, setAttempt] = useState(0);
    const [verified, setVerified] = useState(false);
    useEffect(() => watchProofReadiness(client, (state) => setVerified(state === "ready")), [client]);
    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        const fail = (error: Error): void => {
            if (!signal.aborted) setError(error);
        };
        if (selected) {
            void api.agent(selected, signal).then((result) => {
                if (!signal.aborted) setDetail(result);
            }, fail);
        } else {
            void api.agents(signal).then((result) => {
                if (!signal.aborted) setAgents(result);
            }, fail);
        }
        return () => controller.abort();
    }, [api, selected, attempt]);
    const open = (id?: string): void => {
        setDetail(undefined);
        setError(undefined);
        select(id);
    };
    return (
        <section className={styles.page} aria-labelledby="agents-center-title">
            <h1 id="agents-center-title">{_t("clawdia_center|title")}</h1>
            {selected && (
                <Button kind="tertiary" onClick={() => open()}>
                    {_t("clawdia_center|back")}
                </Button>
            )}
            {error ? (
                <Failure
                    error={error}
                    verified={verified}
                    retry={() => {
                        setError(undefined);
                        setAttempt(attempt + 1);
                    }}
                />
            ) : selected && detail ? (
                <>
                    <h2>{detail.name}</h2>
                    <AgentRecord key={detail.id} api={api} detail={detail} />
                </>
            ) : !selected && agents ? (
                <AgentList agents={agents} select={open} />
            ) : (
                <p role="status">{_t("clawdia_center|loading")}</p>
            )}
        </section>
    );
}
