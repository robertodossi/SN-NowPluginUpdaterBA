import React from 'react'
import { TextLink } from '@servicenow/react-components/TextLink'

/** sys_app sys_id of Now Plugin Updater (identical on every instance it is imported into). */
const APP_SYS_ID = '40e482b0c38d9b505ebcb16bb0013146'

const classic = (target: string) => `/now/nav/ui/classic/params/target/${encodeURIComponent(target)}`

const LINKS = {
    appRecord: classic(`sys_app.do?sys_id=${APP_SYS_ID}`),
    localUpdateSets: classic(
        `sys_update_set_list.do?sysparm_query=application=${APP_SYS_ID}^ORDERBYDESCsys_created_on`,
    ),
    retrievedUpdateSets: classic('sys_remote_update_set_list.do'),
    importXml: classic(
        'upload.do?sysparm_referring_url=sys_remote_update_set_list.do&sysparm_target=sys_remote_update_set',
    ),
}

function Link({ label, href }: { label: string; href: string }) {
    return <TextLink label={label} href={href} opensWindow underlined />
}

export default function ExportPanel() {
    return (
        <section className="npu-panel npu-stack npu-stack--tight" aria-labelledby="npu-export-heading">
            <h2 id="npu-export-heading" style={{ margin: 0, fontSize: '1.125rem' }}>
                Move this application to another instance
            </h2>
            <p className="npu-muted">
                Package Now Plugin Updater as an update set, export it as XML and commit it on the target instance.
                Links open in a new tab.
            </p>

            <h3 className="npu-export__subheading">On this instance (source)</h3>
            <ol className="npu-export__list">
                <li>
                    Open the <Link label="application record" href={LINKS.appRecord} />.
                </li>
                <li>
                    Under <strong>Related Links</strong>, click <strong>Publish to Update Set&hellip;</strong>, confirm
                    or increase the version and click <strong>Publish</strong>. A completed update set containing
                    the whole application is created.
                </li>
                <li>
                    Open the <Link label="update sets of this application" href={LINKS.localUpdateSets} /> and select
                    the one just published (newest first).
                </li>
                <li>
                    Under <strong>Related Links</strong>, click <strong>Export to XML</strong> and save the file.
                </li>
            </ol>

            <h3 className="npu-export__subheading">On the target instance</h3>
            <ol className="npu-export__list">
                <li>
                    Go to <strong>System Update Sets &gt; Retrieved Update Sets</strong> and click{' '}
                    <strong>Import Update Set from XML</strong> (on this instance:{' '}
                    <Link label="import page" href={LINKS.importXml} />,{' '}
                    <Link label="retrieved update sets" href={LINKS.retrievedUpdateSets} />
                    ).
                </li>
                <li>Upload the XML file, then open the retrieved update set.</li>
                <li>
                    Click <strong>Preview Update Set</strong>, resolve any reported problems, then click{' '}
                    <strong>Commit Update Set</strong>.
                </li>
                <li>Open Now Plugin Updater on the target instance with an admin user.</li>
            </ol>
        </section>
    )
}
