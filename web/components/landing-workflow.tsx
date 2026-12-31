"use client";

import {useState, type CSSProperties} from "react";
import {CircleCheck} from "lucide-react";

const examples = [
  {name: "Backup", title: "Encrypted PostgreSQL backup", label: "Local rclone remote", steps: [
    ["Export", "Capture schema and data with pg_dump"],
    ["Encrypt", "Create an age-encrypted archive"],
    ["Upload", "Write the archive and signed manifest"],
    ["Verify", "Read back ciphertext and validate its checksum"],
  ]},
  {name: "Recovery", title: "Restore an encrypted backup", label: "Empty PostgreSQL target", steps: [
    ["Choose a recovery point", "Find the backup in Recovery"],
    ["Verify and decrypt", "Check the manifest and use the age identity"],
    ["Restore", "Load the native archive into an empty database"],
    ["Check the result", "Confirm that sample rows and a view were recovered"],
  ]},
  {name: "Migration", title: "Rehearse a PostgreSQL cutover", label: "Isolated scratch database", steps: [
    ["Export and verify", "Prepare the source archive and checkpoint"],
    ["Mask and restore", "Transform the fixture in an isolated scratch database"],
    ["Reconcile", "Check the target against the migration policy"],
    ["Confirm cutover", "Switch the libpq route after reconciliation"],
  ]},
] as const;

export function LandingWorkflow() {
  const [selected, setSelected] = useState(0);
  const {title, label, steps} = examples[selected];
  return <figure className="landing-diagram stage" aria-label="Interactive DBRaft workflow examples" data-motion="">
    <div className="landing-diagram-toolbar">
      <div className="landing-workflow-picker" role="group" aria-label="Workflow example" style={{"--selected": selected} as CSSProperties}>
        {examples.map(({name}, index) => <button type="button" key={name} aria-pressed={selected === index}
          onClick={() => setSelected(index)}>{name}</button>)}
      </div>
      <span className="landing-example-tag">Synthetic data</span>
    </div>
    <div className="landing-diagram-detail" aria-live="polite">
      <div className="landing-diagram-source"><h2>{title}</h2><p>{label}</p></div>
      <ol key={selected}>
        {steps.map(([name, description], index) => <li key={name} style={{"--step": index} as CSSProperties}>
          <span className="landing-step-number" aria-hidden="true">{index === steps.length - 1 ? <CircleCheck size={20}/> : index + 1}</span>
          {index < steps.length - 1 && <span className="landing-step-link" aria-hidden="true"><i/></span>}
          <div><strong>{name}</strong><p>{description}</p></div>
        </li>)}
      </ol>
    </div>
    <figcaption>Illustrated runs from <a href="https://github.com/lelianto/dbraft/blob/main/docs/validation-plan-1-2.md">the validation report</a>.</figcaption>
  </figure>;
}
