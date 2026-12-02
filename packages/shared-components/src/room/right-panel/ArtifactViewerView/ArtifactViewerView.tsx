/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import React, { type JSX, type ReactNode } from "react";
import { Text } from "@vector-im/compound-web";
import { WarningIcon } from "@vector-im/compound-design-tokens/assets/web/icons";

import { useI18n } from "../../../core/i18n/i18nContext";
import { DocumentViewerView, type DocumentViewerStatus } from "../DocumentViewerView";
import styles from "./ArtifactViewerView.module.css";

/** The lifecycle state presented by the artifact viewer. */
export type ArtifactViewerStatus = DocumentViewerStatus;

/** Props for {@link ArtifactViewerView}. */
export interface ArtifactViewerViewProps {
    /** The lifecycle state currently presented. */
    status: ArtifactViewerStatus;
    /** The name of the agent that wrote the artifact, as shown in the room. */
    agentName: string;
    /** The sandboxed frame the host renders the artifact into. */
    children?: ReactNode;
    /**
     * Whether this browser cannot show artifacts yet. The view then says so in place of the frame; the host
     * renders no frame at all.
     */
    unsupported?: boolean;
    /** Optional CSS class for host-level styling, applied to the outer element. */
    className?: string;
}

/**
 * Shows an agent's HTML artifact on the shared {@link DocumentViewerView} shell, under a fixed notice that
 * says who wrote it and that nobody has checked it. The notice sits outside the artifact's frame, so the
 * artifact can neither hide nor imitate it.
 *
 * The host owns the frame and everything that goes into it.
 */
export function ArtifactViewerView({
    status,
    agentName,
    children,
    unsupported,
    className,
}: Readonly<ArtifactViewerViewProps>): JSX.Element {
    const { translate: _t } = useI18n();

    const notice = (
        <div className={styles.notice} role="note">
            <WarningIcon className={styles.icon} aria-hidden={true} />
            <Text as="span" size="sm">
                {_t("artifact_viewer|notice", { agentName })}
            </Text>
        </div>
    );

    return (
        <DocumentViewerView status={status} toolbar={notice} className={className}>
            {unsupported ? (
                <div className={styles.unsupported} role="status">
                    <Text as="p" size="md">
                        {_t("artifact_viewer|unsupported_browser")}
                    </Text>
                </div>
            ) : (
                <div className={styles.surface} data-testid="artifact-surface">
                    {children}
                </div>
            )}
        </DocumentViewerView>
    );
}
