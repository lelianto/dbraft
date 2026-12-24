"use client";

import {useEffect, useState} from "react";
import {HardDrive} from "lucide-react";
import {databaseBrands, databaseLogoPath} from "../lib/database-brands";
import {dashboardRequest, databaseURL, secondaryButton} from "../lib/dashboard-client";
import {storageProviderName} from "../lib/storage-label";
import type {StorageUsage} from "../lib/storage-usage";
import type {ManagedConnectionSummary} from "./connection-setup";
import {Card} from "./ui/card";

export type WorkerConnection = {id: string; name: string; provider: string};

export const databaseProviders = [
  {value: "neon", label: "Neon", description: "Serverless PostgreSQL", help: "https://neon.com/docs/connect/connect-from-any-app"},
  {value: "supabase", label: "Supabase", description: "Hosted PostgreSQL", help: "https://supabase.com/docs/guides/database/connecting-to-postgres"},
  {value: "postgres", label: "PostgreSQL", description: "Self-hosted or managed"},
  {value: "mysql", label: "MySQL", description: "Self-hosted or managed MySQL"},
  {value: "mariadb", label: "MariaDB", description: "Self-hosted or managed MariaDB"},
  {value: "mongo", label: "MongoDB", description: "Atlas or self-hosted", help: "https://www.mongodb.com/docs/atlas/driver-connection/"},
  {value: "sqlite", label: "SQLite", description: "Local host file (self-hosted)"},
];

export function isPostgresProvider(provider: string) {
  return provider === "postgres" || provider === "neon" || provider === "supabase";
}

function ProviderMark({name}: {name: string}) {
  const brand = databaseBrands.find(item => item.name === name);
  return brand ? <span className="provider-mark" data-kind={brand.kind} aria-hidden="true"><img src={databaseLogoPath(brand.file)} alt="" width={26} height={26}/></span> : null;
}

function databaseProvider(provider: string) {
  return databaseProviders.find(item => item.value === provider)?.label ?? "Configured database";
}

export function SupportedDatabases({connections, enabled, onConnect, workflow, selected, sqliteEnabled = true, mysqlEnabled = true}: {
  connections: WorkerConnection[]; enabled: boolean; onConnect: (provider: string) => void;
  workflow?: "backup" | "migration"; selected?: string; sqliteEnabled?: boolean; mysqlEnabled?: boolean;
}) {
  return <section aria-labelledby="supported-databases" className="space-y-3">
    <h2 className="text-lg font-semibold" id="supported-databases">{workflow ? "Source provider" : "Supported databases"}</h2>
    <div className="provider-catalog">
      {databaseProviders.filter(provider =>
        (workflow !== "migration" || isPostgresProvider(provider.value)) &&
        (sqliteEnabled || provider.value !== "sqlite") &&
        (mysqlEnabled || (provider.value !== "mysql" && provider.value !== "mariadb"))
      ).map(provider => {
        const count = connections.filter(item => item.provider === provider.value).length;
        const active = workflow ? selected === provider.value : undefined;
        return <Card className="provider-card" key={provider.value} data-selected={active}>
          <ProviderMark name={provider.label}/>
          <h3>{provider.label}</h3>
          <p>{provider.description}</p>
          <div className="provider-card-action">
            <button type="button" className={secondaryButton} disabled={!enabled} aria-pressed={active}
              aria-label={`${workflow ? "Choose" : "Connect"} ${provider.label}`} onClick={() => onConnect(provider.value)}>
              {workflow ? active ? "Selected" : "Choose" : "Connect"}
            </button>
            <span className="text-raft-muted">{count} saved</span>
          </div>
        </Card>;
      })}
    </div>
    {!enabled && <p className="notice">An administrator must enable connection management to add databases here.</p>}
  </section>;
}

function Destination({destination, backend}: {destination: string; backend: string | null}) {
  return <div className="connection-directory-destination">
    <HardDrive size={16} className="text-raft-muted" aria-hidden="true"/>
    <div><strong>{storageProviderName(backend)}</strong><span>{destination}</span></div>
  </div>;
}

function WorkerDestination({id}: {id: string}) {
  const [storage, setStorage] = useState<StorageUsage | null>();
  useEffect(() => {
    let current = true;
    dashboardRequest<StorageUsage>(databaseURL("/api/manage", id, {view: "storage-destination"}))
      .then(result => {if (current) setStorage(result);})
      .catch(() => {if (current) setStorage(null);});
    return () => {current = false;};
  }, [id]);
  if (storage?.destination) return <Destination destination={storage.destination} backend={storage.backend}/>;
  return <span className="text-raft-muted">{storage === undefined ? "Reading destination…" : "Destination unavailable"}</span>;
}

export function ConnectionDirectory({connections, workers, backends, active, onManage, onView}: {
  connections: ManagedConnectionSummary[]; workers: WorkerConnection[]; backends: Record<string, string>;
  active: string; onManage: (id: string) => void; onView: (id: string) => void;
}) {
  return <Card className="space-y-3">
    <h2 id="saved-connections" className="text-lg font-semibold">Saved connections</h2>
    {connections.length + workers.length === 0 ? <p className="text-sm text-raft-muted">No connections yet. Choose a supported database above to get started.</p> :
      <div className="connection-directory-scroll" tabIndex={0} role="region" aria-label="Connection list">
        <table className="connection-directory" aria-labelledby="saved-connections">
          <thead><tr><th scope="col">Database source</th><th scope="col">Backup destination</th><th scope="col">Actions</th></tr></thead>
          <tbody>
            {connections.map(({id, name, provider, host, database, storage}) => {
              const remote = storage?.destination.split(":", 1)[0].toLowerCase() ?? "";
              const backend = storage?.google ? "drive" : storage?.s3 ? "s3" : Object.hasOwn(backends, remote) ? backends[remote] : null;
              return <tr key={id} data-selected={id === active}>
                <th scope="row"><strong>{name}</strong><span>{databaseProvider(provider)} · {host} / {database}</span></th>
                <td>{storage ? <Destination destination={storage.destination} backend={backend}/> :
                  <span className="connection-destination-needed">Destination needed</span>}</td>
                <td className="connection-directory-action"><button type="button" className={secondaryButton} aria-label={`Manage ${name}`} onClick={() => onManage(id)}>Manage</button></td>
              </tr>;
            })}
            {workers.map(({id, name, provider}) => <tr key={id} data-selected={id === active}>
              <th scope="row"><strong>{name}</strong><span>{databaseProvider(provider)} · Server-configured worker</span></th>
              <td><WorkerDestination id={id}/></td>
              <td className="connection-directory-action"><a className={secondaryButton} href="#overview" aria-label={`View backups for ${name}`} onClick={() => onView(id)}>View backups</a></td>
            </tr>)}
          </tbody>
        </table>
      </div>}
  </Card>;
}
