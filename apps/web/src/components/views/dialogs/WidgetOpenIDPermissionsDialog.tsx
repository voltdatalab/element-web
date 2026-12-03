/*
Copyright 2024 New Vector Ltd.
Copyright 2021 The Matrix.org Foundation C.I.C.
Copyright 2019 Travis Ralston

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

import React from "react";
import { type Widget } from "matrix-widget-api";

import { _t } from "../../../languageHandler";
import SdkConfig from "../../../SdkConfig";
import BaseDialog from "./BaseDialog";
import DialogButtons from "../elements/DialogButtons";

interface IProps {
    widget: Widget;
    onFinished(): void;
}

/**
 * Tells the person that a widget asked to verify their identity and was refused. Upstream asks whether to allow it;
 * this Element gives Matrix OpenID tokens only to its agents API (see OpenIdGate), so there is nothing to choose.
 */
export default class WidgetOpenIDPermissionsDialog extends React.PureComponent<IProps> {
    public render(): React.ReactNode {
        return (
            <BaseDialog
                className="mx_WidgetOpenIDPermissionsDialog"
                hasCancel={true}
                onFinished={this.props.onFinished}
                title={_t("clawdia_openid|widget_title")}
            >
                <div className="mx_WidgetOpenIDPermissionsDialog_content">
                    <p>{_t("clawdia_openid|widget_description", { brand: SdkConfig.get().brand })}</p>
                    <p className="text-muted">
                        {/* cheap trim to just get the path */}
                        {this.props.widget.templateUrl.split("?")[0].split("#")[0]}
                    </p>
                </div>
                <DialogButtons
                    primaryButton={_t("action|ok")}
                    onPrimaryButtonClick={this.props.onFinished}
                    hasCancel={false}
                />
            </BaseDialog>
        );
    }
}
