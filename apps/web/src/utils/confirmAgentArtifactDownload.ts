/*
Copyright 2026 Volt Data Lab

SPDX-License-Identifier: AGPL-3.0-only
Please see LICENSE in the repository root for full details.
*/

import Modal from "../Modal";
import QuestionDialog from "../components/views/dialogs/QuestionDialog";
import { _t } from "../languageHandler";

/**
 * Ask before an agent artifact is downloaded. Outside Element it is just an HTML file, and opening it runs
 * the agent's code in an ordinary browser tab, with the network and without the viewer's protection.
 *
 * @returns Whether the user chose to download anyway.
 */
export async function confirmAgentArtifactDownload(): Promise<boolean> {
    const { finished } = Modal.createDialog(QuestionDialog, {
        title: _t("artifact_viewer|download_confirm_title"),
        description: _t("artifact_viewer|download_confirm_description"),
        button: _t("artifact_viewer|download_confirm_button"),
        danger: true,
    });
    const [confirmed] = await finished;
    return confirmed === true;
}

/**
 * Ask once before an export whose attachments include agent artifacts, for the same reason as a download.
 *
 * @returns Whether the user chose to include the artifacts' files; dismissing the dialog leaves them out.
 */
export async function confirmAgentArtifactExport(): Promise<boolean> {
    const { finished } = Modal.createDialog(QuestionDialog, {
        title: _t("artifact_viewer|export_confirm_title"),
        description: _t("artifact_viewer|export_confirm_description"),
        button: _t("artifact_viewer|export_confirm_button"),
        cancelButton: _t("artifact_viewer|export_confirm_omit"),
        danger: true,
    });
    const [confirmed] = await finished;
    return confirmed === true;
}
