import React from 'react'
import { TextLink } from '@servicenow/react-components/TextLink'
import { SectionHeading } from '../Bits'

export default function GuideView() {
    return (
        <div className="npu-stack">
            <SectionHeading
                label="How this console works"
                description="A short reference for the update flow and what the statuses mean."
            />

            <section className="npu-panel npu-guide" aria-label="Guide">
                <h3>The flow</h3>
                <ol>
                    <li>
                        <strong>Discover</strong> lists every managed Store application that has a newer
                        version available, with the other applications each update pulls in.
                    </li>
                    <li>
                        <strong>Select</strong> is where you choose what to install. Filter by text or scope,
                        select across the whole filtered set, and page through at 25 to 200 rows at a time.
                        Your selection survives filtering, sorting and paging.
                    </li>
                    <li>
                        <strong>Launch</strong> creates the batch and then enqueues the installs. The
                        confirmation dialog states the instance, lists the selected applications and separately
                        counts the extra applications that will be updated as a consequence.
                    </li>
                    <li>
                        <strong>Monitor</strong> tracks a batch: five counters, per-application status and
                        progress, and the message recorded for each row.
                    </li>
                </ol>

                <h3>Installs run under your own session</h3>
                <p>
                    The server never installs anything. This page calls the platform install API directly with
                    your session token, which means the installs are performed as you, with your roles, and the
                    admin role is required throughout. If your session expires mid-launch the launch stops with
                    a clear message instead of failing the remaining applications.
                </p>
                <p>
                    The install API accepts one request at a time, so applications are enqueued strictly
                    sequentially. A transient &quot;queue busy&quot; or mutex error is normal and is retried
                    automatically with a backoff.
                </p>

                <h3>What &quot;complete&quot; means</h3>
                <p>
                    Success is never inferred from the HTTP response. A row is marked{' '}
                    <strong>complete</strong> only once the server has confirmed that the installed version
                    actually reached the target version. A row marked <strong>failed</strong> carries the
                    reason in its message. Rows left <strong>queued</strong> were never enqueued — usually
                    because the page was closed mid-launch — and can be re-selected in a new batch.
                </p>

                <h3>Dependency impact is informational</h3>
                <p>
                    The &quot;also updated&quot; lists and the additional-applications count come from the
                    instance&apos;s dependency metadata. They are a guide, not a guarantee: when the
                    calculation is incomplete the console says so rather than implying there are no extra
                    applications.
                </p>

                <h3>Scope of this application</h3>
                <p>
                    This console covers Store application updates only. It does not activate plugins, does not
                    sync with the ServiceNow Store and does not unblock the install queue. For those, use the
                    native{' '}
                    <TextLink
                        label="Application Manager"
                        href="/now/nav/ui/classic/params/target/%24addonstore.do"
                        opensWindow
                        underlined
                    />
                    .
                </p>
            </section>
        </div>
    )
}
