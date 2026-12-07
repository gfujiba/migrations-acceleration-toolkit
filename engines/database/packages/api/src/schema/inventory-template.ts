/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Per-workflow inventory CSV template + field-description generation.
 *
 * This module is the single source of truth for the downloadable inventory
 * artifacts served by the discovery pilet:
 *  - the blank CSV template (header row of accepted CSV columns), and
 *  - the field-description CSV (type, mandatory/optional, valid range, purpose).
 *
 * The column set and each field's type/optional flag are read directly from the
 * same `CSV_FIELD_DEFS` / `SQLSERVER_CSV_FIELD_DEFS` maps the upload parser uses,
 * so a template can never drift from what the engine actually accepts. Only the
 * human-facing metadata (scope / valid-range text / purpose / example) lives in
 * the FIELD_DOCS tables below.
 */
import { CSV_FIELD_DEFS, type CsvFieldType } from './inventory.js';
import { SQLSERVER_CSV_FIELD_DEFS } from './sqlserver-inventory.js';
import type { SourceEngine } from './source-engine.js';

/** Human-facing documentation for a single inventory field. */
export interface InventoryFieldDoc {
  /** Logical grouping shown in the description file (e.g. Identity, Performance). */
  scope: string;
  /** What the field is for / how the assessment uses it. */
  purpose: string;
  /** Example value. */
  example: string;
  /** Explicit valid-range text; falls back to a type-derived default when omitted. */
  range?: string;
}

const ORACLE_FIELD_DOCS: Record<string, InventoryFieldDoc> = {
  dbIdentifier: {
    scope: 'Identity',
    purpose:
      'Unique identifier for the database: its name, or for a PDB the CDB and PDB names joined with an underscore (e.g. ORCLCDB_PDB1). Letters, digits, dots, underscores and hyphens only, since the DataPump dump file is named after it; a slash (ORCLCDB/PDB1) is turned into an underscore on import.',
    example: 'ORCLCDB_PDB1',
  },
  clusterName: {
    scope: 'Cluster',
    purpose: 'Name of the cluster or host where the database instance resides.',
    example: 'ClusterName',
  },
  sourceHost: {
    scope: 'Cluster',
    purpose:
      'Host name or address MAT connects to for this database. Databases on the same host share one limit on Exports run at the same time, so write the same host the same way for each of them. Leave blank to treat the database as being on a host of its own.',
    example: 'source-ec2-a.example.internal',
  },
  sourcePort: {
    scope: 'Cluster',
    purpose:
      'Listener port MAT connects to for this database. The data collector fills it in. With the Source host and CDB name it tells apart two databases of the same name on one host, so a later collection does not overwrite one with the other. Leave blank if unknown.',
    example: '1521',
    range: '1 to 65535, or blank',
  },
  cdbName: {
    scope: 'Cluster',
    purpose:
      'Container Database (CDB) name. Leave blank if the database is not a multitenant container.',
    example: 'ORCLCDB',
  },
  sourceServiceName: {
    scope: 'Identity',
    purpose:
      'Oracle service name the DMS Source endpoint connects to (the PDB name for a CDB). Leave blank to use the database identifier.',
    example: 'PDB1',
  },
  sourceEngine: {
    scope: 'Identity',
    purpose:
      'Source database engine type; determines which assessment path is used.',
    example: 'oracle',
    range: 'oracle or sqlserver',
  },
  migrationSchemas: {
    scope: 'Identity',
    purpose:
      'Application schema owners to migrate and verify; the DataPump SCHEMA_EXPR filter and the DMS selection rules are built from this list. Not the database or PDB name.',
    example: 'HR,SALES',
    range: 'Comma-separated Oracle schema names',
  },
  dbEngineVersion: {
    scope: 'Cluster',
    purpose: 'Full version string of the database engine (e.g. 19.0.0.0.0).',
    example: '19.0.0.0.0',
  },
  dbEngineEdition: {
    scope: 'Cluster',
    purpose:
      'Edition of the database engine, such as Enterprise Edition or Standard Edition 2.',
    example: 'Enterprise Edition',
  },
  nodeCount: {
    scope: 'Cluster',
    purpose:
      'Total number of nodes in the cluster. For non-RAC databases this is typically 1.',
    example: '1',
  },
  pdbCount: {
    scope: 'Cluster',
    purpose:
      'Number of Pluggable Databases (PDBs) within the Container Database.',
    example: '1',
  },
  sgaPgaTotalGb: {
    scope: 'Database',
    purpose:
      'Combined System Global Area and Program Global Area memory allocation in gigabytes.',
    example: '0.4',
  },
  storageAllocatedGb: {
    scope: 'Database',
    purpose: 'Total disk storage allocated to the database in gigabytes.',
    example: '1.318',
  },
  storageUsedGb: {
    scope: 'Database',
    purpose: 'Actual disk storage consumed by the database in gigabytes.',
    example: '0',
  },
  tableCount: {
    scope: 'Database',
    purpose: 'Total number of tables in the database.',
    example: '7',
  },
  viewCount: {
    scope: 'Database',
    purpose: 'Total number of views defined in the database.',
    example: '0',
  },
  indexCount: {
    scope: 'Database',
    purpose: 'Total number of indexes across all tables.',
    example: '0',
  },
  storedProcCount: {
    scope: 'Database',
    purpose: 'Number of stored procedures in the database.',
    example: '12',
  },
  functionCount: {
    scope: 'Database',
    purpose: 'Number of user-defined functions in the database.',
    example: '1',
  },
  triggerCount: {
    scope: 'Database',
    purpose: 'Number of database triggers.',
    example: '0',
  },
  tablesWithoutPk: {
    scope: 'Database',
    purpose:
      'Number of tables that do not have a primary key defined, across every application schema.',
    example: '7',
  },
  tablesWithoutPkTables: {
    scope: 'Database',
    purpose:
      'The tables counted in tablesWithoutPk, as OWNER.TABLE. With every one of them listed, Hybrid data migration counts only those in the migration schemas, as it does the DMS-unsupported-type tables; leave it blank and tablesWithoutPk is used as it is.',
    example: 'HR.AUDIT_LOG,SH.SALES',
    range: 'Comma-separated OWNER.TABLE names',
  },
  tablesWithoutKeyCount: {
    scope: 'Database',
    purpose:
      'Number of tables with neither a primary key nor a unique index on NOT NULL columns. AWS DMS cannot identify their rows during CDC. Leave blank if not measured: blank means "not collected", not zero.',
    example: '2',
    range: 'Non-negative integer, or blank',
  },
  tablesWithoutKey: {
    scope: 'Database',
    purpose:
      'The tables counted in tablesWithoutKeyCount, as OWNER.TABLE.',
    example: 'HR.AUDIT_LOG,SALES.TMP_IMPORT',
    range: 'Comma-separated OWNER.TABLE names',
  },
  dmsUnsupportedTypeTableCount: {
    scope: 'Database',
    purpose:
      'Number of tables with a column type AWS DMS does not replicate (BFILE, ROWID, UROWID, ANYDATA, REF, or a user-defined type such as an object type, VARRAY or nested table). DMS writes NULL to such a column during CDC, so Hybrid data migration stays off for a DataPump + DMS database unless none of them is in the migration schemas (dmsUnsupportedTypeTables must list every one for that; otherwise this count is used as it is). Leave blank if not measured: blank means "not collected", which also keeps Hybrid off.',
    example: '0',
    range: 'Non-negative integer, or blank',
  },
  dmsUnsupportedTypeTables: {
    scope: 'Database',
    purpose:
      'The tables counted in dmsUnsupportedTypeTableCount, as OWNER.TABLE.',
    example: 'HR.DOCUMENT_FILES',
    range: 'Comma-separated OWNER.TABLE names',
  },
  featureUsage: {
    scope: 'Database',
    purpose:
      'Comma-separated list of Oracle features in use (e.g. Oracle Multitenant, Parallel SQL Query Execution).',
    example: 'Oracle Multitenant, Parallel SQL Query Execution',
  },
  dbLinkCount: {
    scope: 'Database',
    purpose: 'Number of database links configured.',
    example: '2',
  },
  saPrivilegeCount: {
    scope: 'Database',
    purpose:
      'Number of users or roles with SYSDBA / system administrator privileges.',
    example: '0',
  },
  jobCount: {
    scope: 'Database',
    purpose:
      'Number of scheduled jobs (DBMS_SCHEDULER or DBMS_JOB) in the database.',
    example: '14',
  },
  biComponents: {
    scope: 'Database',
    purpose:
      'Comma-separated list of Business Intelligence components in use (e.g. Oracle BI Publisher). Enter "None" if not applicable.',
    example: 'None',
  },
  haSetup: {
    scope: 'Database',
    purpose:
      'High Availability configuration such as Data Guard or Active Data Guard. Enter "None" if not configured.',
    example: 'None',
  },
  eeFeatureUsage: {
    scope: 'Database',
    purpose:
      'Comma-separated list of Enterprise Edition-specific features in use (e.g. Real Application Clusters, Partitioning).',
    example: 'Parallel SQL Query Execution',
  },
  clusterVcpuCount: {
    scope: 'Cluster',
    purpose:
      'Aggregated number of virtual CPUs across all nodes in the cluster.',
    example: '4',
  },
  clusterTotalMemoryGb: {
    scope: 'Cluster',
    purpose:
      'Aggregated total physical memory across all cluster nodes in gigabytes.',
    example: '31',
  },
  clusterFreeMemoryGb: {
    scope: 'Cluster',
    purpose:
      'Aggregated free (available) memory across all cluster nodes in gigabytes.',
    example: '15',
  },
  clusterTotalStorageGb: {
    scope: 'Cluster',
    purpose:
      'Aggregated total storage capacity across all cluster nodes in gigabytes.',
    example: '4',
  },
  clusterCpuAvgP99: {
    scope: 'Cluster',
    purpose: 'Cluster-level average vCPU usage at the 99th percentile.',
    example: '0.16',
  },
  clusterCpuMaxP90: {
    scope: 'Cluster',
    purpose: 'Cluster-level maximum vCPU usage at the 90th percentile.',
    example: '0.3',
  },
  clusterIopsAvgP99: {
    scope: 'Cluster',
    purpose:
      'Cluster-level average I/O operations per second at the 99th percentile.',
    example: '5',
  },
  clusterIopsMaxP50: {
    scope: 'Cluster',
    purpose:
      'Cluster-level maximum I/O operations per second at the 50th percentile.',
    example: '8',
  },
  clusterThroughputAvgP99: {
    scope: 'Cluster',
    purpose:
      'Cluster-level average data throughput at the 99th percentile in megabytes per second.',
    example: '0.124',
  },
  clusterThroughputMaxP50: {
    scope: 'Cluster',
    purpose:
      'Cluster-level maximum data throughput at the 50th percentile in megabytes per second.',
    example: '0.114',
  },
  clusterNetThroughputAvg: {
    scope: 'Cluster',
    purpose:
      'Cluster-level average network throughput in megabytes per second.',
    example: '0.012',
  },
  clusterNetThroughputMax: {
    scope: 'Cluster',
    purpose:
      'Cluster-level maximum network throughput in megabytes per second.',
    example: '0',
  },
  dbCpuAvgP99: {
    scope: 'Database',
    purpose:
      'Database-level average vCPU usage at the 99th percentile. Optional.',
    example: '0.04',
  },
  dbCpuMaxP90: {
    scope: 'Database',
    purpose:
      'Database-level maximum vCPU usage at the 90th percentile. Optional.',
    example: '0.08',
  },
  dbIopsAvgP99: {
    scope: 'Database',
    purpose:
      'Database-level average I/O operations per second at the 99th percentile. Optional.',
    example: '15',
  },
  dbIopsMaxP50: {
    scope: 'Database',
    purpose:
      'Database-level maximum I/O operations per second at the 50th percentile. Optional.',
    example: '0',
  },
  dbThroughputAvgP99: {
    scope: 'Database',
    purpose:
      'Database-level average data throughput at the 99th percentile in megabytes per second. Optional.',
    example: '0.156',
  },
  dbThroughputMaxP50: {
    scope: 'Database',
    purpose:
      'Database-level maximum data throughput at the 50th percentile in megabytes per second. Optional.',
    example: '0',
  },
  dbRedoRateAvgP99: {
    scope: 'Database',
    purpose:
      'Average redo log generation rate at the 99th percentile in megabytes per second.',
    example: '0.21',
  },
  dbRedoRateMaxP50: {
    scope: 'Database',
    purpose:
      'Maximum redo log generation rate at the 50th percentile in megabytes per second.',
    example: '0.001',
  },
  isIsvCotsApplication: {
    scope: 'Questionnaire',
    purpose:
      'Is this database used by an Independent Software Vendor (ISV) or Commercial Off-The-Shelf (COTS) application?',
    example: 'Y',
  },
  isCompatibleWithMinimumVersion: {
    scope: 'Questionnaire',
    purpose:
      'Is the application compatible with the minimum supported database engine version on the target platform?',
    example: 'Y',
  },
  isCOTSApplicationCompatibleWithMinimumSupportedVersion: {
    scope: 'Questionnaire',
    purpose:
      'If this is a COTS application, is it certified to run on the minimum supported version of the target database engine?',
    example: 'Y',
  },
  osLevelAccessRequired: {
    scope: 'Questionnaire',
    purpose:
      'Does the application or DBA workflow require direct operating system-level access to the database host?',
    example: 'Y',
  },
  systemAccessRequired: {
    scope: 'Questionnaire',
    purpose:
      'Does the application require SYSDBA or SYSTEM-level database privileges?',
    example: 'Y',
  },
  preferLicenseIncluded: {
    scope: 'Questionnaire',
    purpose:
      'Should the target deployment use a License Included pricing model rather than Bring Your Own License (BYOL)?',
    example: 'Y',
  },
  optimiseForLicense: {
    scope: 'Questionnaire',
    purpose:
      'Should the assessment optimize the target recommendation for license cost reduction?',
    example: 'N',
  },
  isReadReplicaRequired: {
    scope: 'Questionnaire',
    purpose:
      'Does the application require read replica functionality on the target platform?',
    example: 'Y',
  },
  readReplicaCount: {
    scope: 'Questionnaire',
    purpose:
      'How many read-replica instances are required (1-100). Disabled and set to 0 when read replica is not required.',
    example: '1',
    range: 'Integer 0-100',
  },
  preferEnterpriseEdition: {
    scope: 'Questionnaire',
    purpose:
      'Should the target deployment use an Enterprise Edition-equivalent service tier?',
    example: 'Y',
  },
  minimalCutoverDowntimeRequired: {
    scope: 'Questionnaire',
    purpose: 'Is minimal cutover downtime required during migration?',
    example: 'N',
  },
  preferGoldenGate: {
    scope: 'Questionnaire',
    purpose:
      'Is Oracle GoldenGate the preferred replication method for migration?',
    example: 'N',
  },
  racRequired: {
    scope: 'Questionnaire',
    purpose:
      'Does the target database have to run an Oracle Real Application Clusters (RAC) cluster? This is about the target, not the source: whether the source runs RAC today is read from Feature usage. Answer N to consolidate a RAC source onto a single instance, Y to keep (or introduce) RAC — Amazon RDS does not offer RAC, so Y routes the database to an AWS Database Specialist SA.',
    example: 'N',
  },
  requireMultiAZ: {
    scope: 'Questionnaire',
    purpose: 'Is Multi-AZ deployment required for high availability?',
    example: 'N',
  },
  targetAWSRegion: {
    scope: 'Questionnaire',
    purpose:
      'AWS region where the database will be migrated (e.g. ap-southeast-2, us-east-1).',
    example: 'ap-southeast-2',
    range: 'Valid AWS region code (e.g. us-east-1)',
  },
  targetVpcCidr: {
    scope: 'Questionnaire',
    purpose:
      "CIDR of the Target VPC the generated IaC creates. Leave blank for 10.0.0.0/16. Choose a range that overlaps neither the customer's on-premises network nor MAT's VPC (or another Target VPC) if they will be connected to it, because MAT reaches the Target RDS over a network path built outside the generated IaC. Can also be set in Review Assessment. (Optional)",
    example: '10.50.0.0/16',
    range: 'IPv4 network CIDR, /16 to /21 (e.g. 10.50.0.0/16)',
  },
  Environment: {
    scope: 'Questionnaire',
    purpose:
      'Is this database deployed in a production or non-production environment? (Optional)',
    example: 'prod',
    range: 'prod or non-prod',
  },
};

const SQLSERVER_FIELD_DOCS: Record<string, InventoryFieldDoc> = {
  'Server Name': {
    scope: 'Identity',
    purpose:
      'Host/server name that uniquely identifies the SQL Server instance.',
    example: 'EC2AMAZ-9YSK2PZ',
  },
  'Migration Databases': {
    scope: 'Identity',
    purpose:
      'User databases on this server to migrate, separated by commas. None, or a blank field in the Edit modal, means only assess this server, which leaves it out of the waves. An uploaded row needs a list or None, or it is not imported. MAT backs up and restores only the databases listed here, each under this name. The collector lists every online user database; remove the ones that are not moving. It leaves out databases whose name has a comma or is None: this list cannot hold them, so MAT cannot migrate them.',
    example: 'Sales,Hr,Inventory',
    range: 'Comma-separated database names, or None',
  },
  'SQL Server Current Edition': {
    scope: 'Identity',
    purpose:
      'Current SQL Server edition (e.g. Enterprise/Standard/Express/Developer Edition).',
    example: 'Standard Edition (64-bit)',
  },
  'SQL Server current Version': {
    scope: 'Identity',
    purpose: 'Full SQL Server product version string.',
    example: '13.0.6300.2',
  },
  'Sql server Source': {
    scope: 'Identity',
    purpose:
      'Source/collection origin of the record as reported by the collector.',
    example: 'System.Object[]',
  },
  'SQL Server Replication': {
    scope: 'Features',
    purpose:
      'Whether SQL Server replication is configured/in use on the SQL Server instance. Used to flag features that affect RDS/RDS Custom/EC2 target compatibility.',
    example: 'N',
  },
  'Heterogeneous linked server': {
    scope: 'Features',
    purpose:
      'Whether a heterogeneous linked server is configured/in use on the SQL Server instance. Used to flag features that affect RDS/RDS Custom/EC2 target compatibility.',
    example: 'N',
  },
  'Database Log Shipping': {
    scope: 'Features',
    purpose:
      'Whether database log shipping is configured/in use on the SQL Server instance. Used to flag features that affect RDS/RDS Custom/EC2 target compatibility.',
    example: 'N',
  },
  FILESTREAM: {
    scope: 'Features',
    purpose:
      'Whether FILESTREAM is configured/in use on the SQL Server instance. Used to flag features that affect RDS/RDS Custom/EC2 target compatibility.',
    example: 'Y',
  },
  'Resource Governor': {
    scope: 'Features',
    purpose:
      'Whether Resource Governor is configured/in use on the SQL Server instance. Used to flag features that affect RDS/RDS Custom/EC2 target compatibility.',
    example: 'N',
  },
  'Service Broker Endpoints': {
    scope: 'Features',
    purpose:
      'Whether Service Broker endpoints is configured/in use on the SQL Server instance. Used to flag features that affect RDS/RDS Custom/EC2 target compatibility.',
    example: 'N',
  },
  'Non Standard Extended Proc': {
    scope: 'Features',
    purpose:
      'Whether non-standard extended stored procedures is configured/in use on the SQL Server instance. Used to flag features that affect RDS/RDS Custom/EC2 target compatibility.',
    example: 'Y',
  },
  'TSQL Endpoints': {
    scope: 'Features',
    purpose:
      'Whether T-SQL endpoints is configured/in use on the SQL Server instance. Used to flag features that affect RDS/RDS Custom/EC2 target compatibility.',
    example: 'N',
  },
  PolyBase: {
    scope: 'Features',
    purpose:
      'Whether PolyBase is configured/in use on the SQL Server instance. Used to flag features that affect RDS/RDS Custom/EC2 target compatibility.',
    example: 'N',
  },
  'File Table': {
    scope: 'Features',
    purpose:
      'Whether FileTable is configured/in use on the SQL Server instance. Used to flag features that affect RDS/RDS Custom/EC2 target compatibility.',
    example: 'N',
  },
  'buffer Pool Extension': {
    scope: 'Features',
    purpose:
      'Whether buffer pool extension is configured/in use on the SQL Server instance. Used to flag features that affect RDS/RDS Custom/EC2 target compatibility.',
    example: 'Y',
  },
  'Stretch DB': {
    scope: 'Features',
    purpose:
      'Whether Stretch Database is configured/in use on the SQL Server instance. Used to flag features that affect RDS/RDS Custom/EC2 target compatibility.',
    example: 'Y',
  },
  'Trust Worthy On': {
    scope: 'Features',
    purpose:
      'Whether the TRUSTWORTHY database property is configured/in use on the SQL Server instance. Used to flag features that affect RDS/RDS Custom/EC2 target compatibility.',
    example: 'N',
  },
  'Server Side Trigger': {
    scope: 'Features',
    purpose:
      'Whether server-side (logon/DDL) triggers is configured/in use on the SQL Server instance. Used to flag features that affect RDS/RDS Custom/EC2 target compatibility.',
    example: 'N',
  },
  'R & Machine Learning': {
    scope: 'Features',
    purpose:
      'Whether R and Machine Learning Services is configured/in use on the SQL Server instance. Used to flag features that affect RDS/RDS Custom/EC2 target compatibility.',
    example: 'Y',
  },
  'Data Quality Services': {
    scope: 'Features',
    purpose:
      'Whether Data Quality Services is configured/in use on the SQL Server instance. Used to flag features that affect RDS/RDS Custom/EC2 target compatibility.',
    example: 'N',
  },
  'Policy Based Management': {
    scope: 'Features',
    purpose:
      'Whether Policy-Based Management is configured/in use on the SQL Server instance. Used to flag features that affect RDS/RDS Custom/EC2 target compatibility.',
    example: 'N',
  },
  'CLR Enabled (only supported in Ver 2016)': {
    scope: 'Features',
    purpose:
      'Whether CLR integration (only supported from Ver 2016) is configured/in use on the SQL Server instance. Used to flag features that affect RDS/RDS Custom/EC2 target compatibility.',
    example: 'Y',
  },
  'Free Check': {
    scope: 'Database',
    purpose:
      'Free-form advisory/check note emitted by the collector (e.g. Elasticache suitability).',
    example: 'Server/DB can benefit from Elasticache',
  },
  'DB count Over 100': {
    scope: 'Database',
    purpose:
      'Whether the instance hosts more than 100 databases (affects RDS eligibility).',
    example: 'N',
  },
  'Total DB Size in GB': {
    scope: 'Database',
    purpose: 'Total size of all databases on the instance, in GB.',
    example: '475.06',
  },
  'Total Storage(GB)': {
    scope: 'Database',
    purpose: 'Total storage provisioned/consumed on the instance, in GB.',
    example: '4554.22',
  },
  'Always ON AG enabled': {
    scope: 'Resiliency',
    purpose: 'Whether Always On Availability Groups are enabled.',
    example: 'N',
  },
  'Always ON FCI enabled': {
    scope: 'Resiliency',
    purpose: 'Whether Always On Failover Cluster Instances are enabled.',
    example: 'Y',
  },
  'Server Role Desc': {
    scope: 'Resiliency',
    purpose:
      'Role of the server in the replication/HA topology (Primary/Secondary/Readable).',
    example: 'Secondary',
  },
  'Read Only Replica': {
    scope: 'Resiliency',
    purpose: 'Whether the instance serves as a read-only replica.',
    example: 'N',
  },
  'Online Indexes': {
    scope: 'Resiliency',
    purpose: 'Whether online index operations are used (Enterprise feature).',
    example: 'N',
  },
  'RDS Compatible': {
    scope: 'Compatibility',
    purpose:
      'Pre-computed flag: instance is compatible with Amazon RDS for SQL Server.',
    example: 'Y',
  },
  'RDS Custom Compatible': {
    scope: 'Compatibility',
    purpose:
      'Pre-computed flag: instance is compatible with RDS Custom for SQL Server.',
    example: 'Y',
  },
  'EC2 Compatible': {
    scope: 'Compatibility',
    purpose:
      'Pre-computed flag: instance is compatible with SQL Server on EC2.',
    example: 'Y',
  },
  Elasticache: {
    scope: 'Compatibility',
    purpose:
      'Advisory note on whether the workload can benefit from Amazon ElastiCache.',
    example: 'check read vs write queries',
  },
  'Enterprise Level Feature Used': {
    scope: 'Features',
    purpose:
      'Comma-separated list of Enterprise-level SQL Server features in use (e.g. TransparentDatabaseEncryption, InMemoryOLTP, Partitioning). Use "None" if none.',
    example: 'TransparentDatabaseEncryption, Compression',
  },
  'Logical CPU Count': {
    scope: 'Performance',
    purpose:
      'Number of logical CPUs (vCPUs) on the server. Drives target instance sizing.',
    example: '12',
  },
  'MaxMemorySettings GB': {
    scope: 'Performance',
    purpose:
      'Configured max server memory in GB. Drives target instance sizing.',
    example: '22',
  },
  'Collection Time': {
    scope: 'Performance',
    purpose: 'Duration of the metric collection window, in minutes.',
    example: '1440',
  },
  'CPU Pressure Utilization(%)': {
    scope: 'Performance',
    purpose: 'CPU pressure / signal-wait utilization as a percentage.',
    example: '11',
  },
  CPu95Percentile: {
    scope: 'Performance',
    purpose: '95th percentile CPU utilization as a percentage.',
    example: '54',
  },
  'Total CPU Utilization(%)': {
    scope: 'Performance',
    purpose: 'Average total CPU utilization as a percentage.',
    example: '37',
  },
  'Server Memory Utlization%': {
    scope: 'Performance',
    purpose: 'Server memory utilization as a percentage.',
    example: '82',
  },
  MAX_Totaliops: {
    scope: 'Performance',
    purpose: 'Maximum observed total IOPS during the collection window.',
    example: '434',
  },
  'MAX_ThroughPut(MB)': {
    scope: 'Performance',
    purpose:
      'Maximum observed I/O throughput in MB/s during the collection window.',
    example: '79',
  },
  MIN_Totaliops: {
    scope: 'Performance',
    purpose: 'Minimum observed total IOPS during the collection window.',
    example: '435',
  },
  'MIN_ThroughPut(MB)': {
    scope: 'Performance',
    purpose:
      'Minimum observed I/O throughput in MB/s during the collection window.',
    example: '44',
  },
  AVG_Totaliops: {
    scope: 'Performance',
    purpose:
      'Average total IOPS during the collection window. Drives storage sizing.',
    example: '449',
  },
  'AVG_ThroughPut(MB)': {
    scope: 'Performance',
    purpose:
      'Average I/O throughput in MB/s during the collection window. Drives storage sizing.',
    example: '53',
  },
  'SQl server edition': {
    scope: 'Identity',
    purpose:
      'Short edition code used for cost/licensing (e.g. EE, SE, EX, DE).',
    example: 'SE',
  },
  DBCount: {
    scope: 'Database',
    purpose: 'Number of user databases on the instance.',
    example: '14',
  },
  'DBTtoalSize(GB)': {
    scope: 'Database',
    purpose: 'Total size of user databases in GB (secondary size metric).',
    example: '30',
  },
  isCOTSApplication: {
    scope: 'Questionnaire',
    purpose:
      'Is this instance used by a Commercial Off-The-Shelf (COTS) application?',
    example: 'Y',
  },
  isCompatibleWithMinimumVersion: {
    scope: 'Questionnaire',
    purpose:
      'Is the application compatible with the minimum supported target engine version?',
    example: 'Y',
  },
  isCOTSApplicationCompatibleWithMinimumSupportedVersion: {
    scope: 'Questionnaire',
    purpose:
      'If a COTS app, is it certified for the minimum supported target version?',
    example: 'Y',
  },
  osLevelAccessRequired: {
    scope: 'Questionnaire',
    purpose: 'Does the workload require OS-level access to the database host?',
    example: 'N',
  },
  systemAccessRequired: {
    scope: 'Questionnaire',
    purpose: 'Does the workload require sysadmin / SYSTEM-level privileges?',
    example: 'N',
  },
  softwareAssuranceAvailable: {
    scope: 'Questionnaire',
    purpose:
      'Is Microsoft Software Assurance available (enables License Mobility / BYOL)?',
    example: 'Y',
  },
  isReadReplicaRequired: {
    scope: 'Questionnaire',
    purpose:
      'Does the application require read replica functionality on the target?',
    example: 'N',
  },
  readReplicaCount: {
    scope: 'Questionnaire',
    purpose: 'How many read-replica instances are required.',
    example: '0',
    range: 'Integer 0-100',
  },
  isRebuildingIndexesOnlineRequired: {
    scope: 'Questionnaire',
    purpose:
      'Is online index rebuild required (Enterprise feature) on the target?',
    example: 'N',
  },
  isUpgradeTo2019OrNewerPlanned: {
    scope: 'Questionnaire',
    purpose: 'Is an upgrade to SQL Server 2019 or newer planned?',
    example: 'Y',
  },
  allTableHavePK: {
    scope: 'Questionnaire',
    purpose:
      'Do all tables have a primary key (relevant for certain replication paths)?',
    example: 'Y',
  },
  minimalCutoverDowntimeRequired: {
    scope: 'Questionnaire',
    purpose: 'Is minimal cutover downtime required during migration?',
    example: 'N',
  },
  usesSparseColumns: {
    scope: 'Questionnaire',
    purpose: 'Does any database use sparse columns?',
    example: 'N',
  },
  usesComputedColumns: {
    scope: 'Questionnaire',
    purpose: 'Does any database use computed columns?',
    example: 'N',
  },
  usesTemporalTables: {
    scope: 'Questionnaire',
    purpose: 'Does any database use temporal (system-versioned) tables?',
    example: 'N',
  },
  usesColumnLevelEncryption: {
    scope: 'Questionnaire',
    purpose: 'Does any database use column-level encryption?',
    example: 'N',
  },
  usesMemoryOptimizedTables: {
    scope: 'Questionnaire',
    purpose: 'Does any database use memory-optimized (In-Memory OLTP) tables?',
    example: 'N',
  },
  usesDelayedDurability: {
    scope: 'Questionnaire',
    purpose: 'Does any database use delayed durability?',
    example: 'N',
  },
  requireMultiAZ: {
    scope: 'Questionnaire',
    purpose: 'Is Multi-AZ deployment required for high availability?',
    example: 'Y',
  },
  targetAWSRegion: {
    scope: 'Questionnaire',
    purpose:
      'AWS region where the database will be migrated. Defaults to us-east-1 when left blank.',
    example: 'us-east-1',
    range: 'Valid AWS region code (e.g. us-east-1)',
  },
  Environment: {
    scope: 'Questionnaire',
    purpose: 'Is this database production or non-production?',
    example: 'prod',
    range: 'prod or non-prod',
  },
};

/** Default valid-range text derived from a CSV field type. */
function rangeForType(type: CsvFieldType): string {
  switch (type) {
    case 'boolean':
      return 'Y or N';
    case 'integer':
      return 'Non-negative integer (>= 0)';
    case 'float':
      return 'Non-negative number (>= 0)';
    case 'percentage':
      return 'Non-negative number (>= 0)';
    case 'list':
      return 'Comma-separated list (use "None" if empty)';
    case 'string':
    default:
      return 'Free text';
  }
}

function defMapFor(engine: SourceEngine) {
  return engine === 'sqlserver' ? SQLSERVER_CSV_FIELD_DEFS : CSV_FIELD_DEFS;
}

function docMapFor(engine: SourceEngine): Record<string, InventoryFieldDoc> {
  return engine === 'sqlserver' ? SQLSERVER_FIELD_DOCS : ORACLE_FIELD_DOCS;
}

/** Quote a CSV cell when it contains a comma, quote, or newline. */
function csvCell(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return '"' + value.replace(/"/g, '""') + '"';
  }
  return value;
}

/** Download file names, per engine and artifact kind. */
export const INVENTORY_TEMPLATE_FILENAMES: Record<
  SourceEngine,
  { template: string; description: string }
> = {
  oracle: {
    template: 'oracle-inventory-template.csv',
    description: 'oracle-inventory-template-description.csv',
  },
  sqlserver: {
    template: 'sqlserver-inventory-template.csv',
    description: 'sqlserver-inventory-template-description.csv',
  },
};

/**
 * Blank CSV template for the given engine: a single header row listing every
 * accepted CSV column, in the order the parser defines them.
 */
export function buildInventoryTemplateCsv(engine: SourceEngine): string {
  const headers = Object.keys(defMapFor(engine));
  return headers.map(csvCell).join(',') + '\n';
}

/**
 * Field-description CSV for the given engine. One row per accepted CSV column
 * with: Field Name, Scope, Type, Mandatory/Optional, Valid Range, Purpose,
 * Example.
 */
export function buildInventoryTemplateDescriptionCsv(
  engine: SourceEngine,
): string {
  const defs = defMapFor(engine);
  const docs = docMapFor(engine);
  const rows: string[][] = [
    [
      'Field Name',
      'Scope',
      'Type',
      'Mandatory/Optional',
      'Valid Range',
      'Purpose',
      'Example',
    ],
  ];
  for (const [header, def] of Object.entries(defs)) {
    const doc = docs[header];
    rows.push([
      header,
      doc?.scope ?? '',
      def.type,
      def.optional ? 'Optional' : 'Mandatory',
      doc?.range ?? rangeForType(def.type),
      doc?.purpose ?? '',
      doc?.example ?? '',
    ]);
  }
  return rows.map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
}

/**
 * Field purpose text keyed by internal field name — the exact "Purpose" strings
 * from the field-description CSV. Consumed by the discovery pilet to show a
 * per-column tooltip that matches the downloadable description file.
 */
export function getInventoryFieldPurposes(
  engine: SourceEngine,
): Record<string, string> {
  const defs = defMapFor(engine);
  const docs = docMapFor(engine);
  const purposes: Record<string, string> = {};
  for (const [header, def] of Object.entries(defs)) {
    const purpose = docs[header]?.purpose;
    if (purpose) purposes[def.fieldName] = purpose;
  }
  // The inventory table renders SQL Server records under the shared
  // `dbIdentifier` column (populated from Server Name), so mirror that purpose.
  if (engine === 'sqlserver' && purposes.serverName && !purposes.dbIdentifier) {
    purposes.dbIdentifier = purposes.serverName;
  }
  return purposes;
}
