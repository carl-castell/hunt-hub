import { Request, Response } from 'express';
import { eq, sql, and } from 'drizzle-orm';
import { DOMParser, type Document as XmlDocument } from '@xmldom/xmldom';
import { db } from '@/db';
import { areasTable } from '@/db/schema/areas';
import { standsTable } from '@/db/schema/stands';
import { audit } from '@/services/audit';
import { standDetailsSchema, type StandDetailsInput } from '@/schemas';
import { nextUnnamedNumber, numberTaken, updateStandDetails } from '@/services/stands';
import { isStandStatus, STAND_STATUSES } from '@/shared/standStatus';
import { logError } from '@/utils/logError';

/**
 * The WFS 1.1 server that QGIS talks to (see README.md in this folder):
 * GetCapabilities, DescribeFeatureType and GetFeature for reading, and
 * Transaction (insert, update, delete) for editing area boundaries and stands.
 * Every request is scoped to the estate of the manager's QGIS key. Errors are
 * answered as OWS ExceptionReports, because that is what QGIS shows the user.
 */

const WFS_NS  = 'http://www.opengis.net/wfs';
const GML_NS  = 'http://www.opengis.net/gml';
const OWS_NS  = 'http://www.opengis.net/ows';

// ── Helpers ───────────────────────────────────────────────────────────────────

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function sendXml(res: Response, status: number, body: string) {
  res.status(status).type('text/xml').send(body);
}

/** Answers with an OGC ExceptionReport, the error format QGIS shows to the user. */
function sendException(res: Response, code: string, message: string, status = 400) {
  sendXml(res, status, `<?xml version="1.0" encoding="UTF-8"?>
<ows:ExceptionReport xmlns:ows="${OWS_NS}" version="1.1.0" language="en">
  <ows:Exception exceptionCode="${code}">
    <ows:ExceptionText>${escapeXml(message)}</ows:ExceptionText>
  </ows:Exception>
</ows:ExceptionReport>`);
}

function parseAreaId(typeName: string): number | null {
  const m = typeName.match(/^stands_(\d+)$/);
  return m ? Number(m[1]) : null;
}

function parseAreaPolygonId(typeName: string): number | null {
  const m = typeName.match(/^area_(\d+)$/);
  return m ? Number(m[1]) : null;
}

function stripNs(s: string): string {
  return s.includes(':') ? s.split(':').pop()! : s;
}

/** The element children of a node (skips text and comments). */
function childElements(el: Element): Element[] {
  const elements: Element[] = [];
  for (let i = 0; i < el.childNodes.length; i++) {
    const c = el.childNodes[i] as Element;
    if (c.nodeType === 1) elements.push(c);
  }
  return elements;
}

function getChildText(el: Element, localName: string): string | null {
  for (let i = 0; i < el.childNodes.length; i++) {
    const n = el.childNodes[i] as Element;
    if (n.nodeType === 1 && n.localName === localName) {
      return n.textContent ?? null;
    }
  }
  return null;
}

function getChildElement(el: Element, localName: string): Element | null {
  for (let i = 0; i < el.childNodes.length; i++) {
    const n = el.childNodes[i] as Element;
    if (n.nodeType === 1 && n.localName === localName) return n;
  }
  return null;
}

function getElementsByLocalName(el: Element | XmlDocument, localName: string): Element[] {
  const results: Element[] = [];
  function walk(node: Element | XmlDocument) {
    const children = node.childNodes;
    for (let i = 0; i < children.length; i++) {
      const c = children[i] as Element;
      if (c.nodeType === 1) {
        if (c.localName === localName) results.push(c);
        walk(c);
      }
    }
  }
  walk(el);
  return results;
}

// Collect all (prefix → namespaceURI) pairs used anywhere in the subtree.
function gatherNamespaces(el: Element, ns: Map<string, string>) {
  if (el.namespaceURI) {
    const colon = el.tagName.indexOf(':');
    if (colon > 0) ns.set(el.tagName.slice(0, colon), el.namespaceURI);
  }
  for (let i = 0; i < el.childNodes.length; i++) {
    const c = el.childNodes[i] as Element;
    if (c.nodeType === 1) gatherNamespaces(c, ns);
  }
}

// Serialises a GML geometry element to a string for ST_GeomFromGML.
// Injects xmlns declarations on the root element so libxml2/PostGIS can parse
// namespace-prefixed elements whose declarations live on an ancestor node.
function serializeElement(el: Element): string {
  const nsDecls = new Map<string, string>();
  gatherNamespaces(el, nsDecls);

  function walk(node: Element, isRoot: boolean): string {
    let s = `<${node.tagName}`;
    const alreadyDeclared = new Set<string>();
    for (let i = 0; i < node.attributes.length; i++) {
      const a = node.attributes[i];
      s += ` ${a.name}="${escapeXml(a.value)}"`;
      if (a.name.startsWith('xmlns:')) alreadyDeclared.add(a.name.slice(6));
    }
    if (isRoot) {
      for (const [prefix, uri] of nsDecls) {
        if (!alreadyDeclared.has(prefix)) s += ` xmlns:${prefix}="${escapeXml(uri)}"`;
      }
    }
    s += '>';
    for (let i = 0; i < node.childNodes.length; i++) {
      const c = node.childNodes[i];
      if ((c as Element).nodeType === 1) s += walk(c as Element, false);
      else if (c.nodeType === 3) s += escapeXml(c.textContent ?? '');
    }
    s += `</${node.tagName}>`;
    return s;
  }

  return walk(el, true);
}

// Parse a ring container (exterior/outerBoundaryIs/interior/innerBoundaryIs)
// → WKT ring string like "(lon lat, lon lat, ...)" or null.
function gmlRingToWkt(container: Element): string | null {
  const lr = getChildElement(container, 'LinearRing');
  if (!lr) return null;
  const posListEl = getChildElement(lr, 'posList');
  if (!posListEl) return null;
  const nums = (posListEl.textContent ?? '').trim().split(/\s+/).map(Number).filter(n => !isNaN(n));
  if (nums.length < 6 || nums.length % 2 !== 0) return null;
  const pts: string[] = [];
  for (let i = 0; i + 1 < nums.length; i += 2) pts.push(`${nums[i]} ${nums[i + 1]}`);
  return `(${pts.join(',')})`;
}

// Convert a GML polygon/multipolygon element to WKT so we can use
// ST_GeomFromText instead of ST_GeomFromGML. QGIS sends mixed GML 2/3
// (MultiPolygon + polygonMember containers with GML 3 posList coordinates)
// which some PostGIS versions reject in ST_GeomFromGML.
function gmlPolygonToWkt(geomEl: Element): string | null {
  const name = geomEl.localName;

  const parsePolygon = (polygonEl: Element): string | null => {
    const rings: string[] = [];
    for (let i = 0; i < polygonEl.childNodes.length; i++) {
      const child = polygonEl.childNodes[i] as Element;
      if (child.nodeType !== 1) continue;
      const ln = child.localName;
      if (ln === 'exterior' || ln === 'outerBoundaryIs' || ln === 'interior' || ln === 'innerBoundaryIs') {
        const ring = gmlRingToWkt(child);
        if (ring) rings.push(ring);
      }
    }
    return rings.length > 0 ? `(${rings.join(',')})` : null;
  };

  if (name === 'Polygon') {
    const poly = parsePolygon(geomEl);
    return poly ? `MULTIPOLYGON(${poly})` : null;
  }

  if (name === 'MultiPolygon' || name === 'MultiSurface' || name === 'GeometryCollection') {
    const wktPolygons: string[] = [];
    for (let i = 0; i < geomEl.childNodes.length; i++) {
      const member = geomEl.childNodes[i] as Element;
      if (member.nodeType !== 1) continue;
      const mln = member.localName;
      if (mln !== 'polygonMember' && mln !== 'surfaceMember' && mln !== 'geometryMember') continue;
      for (let j = 0; j < member.childNodes.length; j++) {
        const child = member.childNodes[j] as Element;
        if (child.nodeType !== 1 || child.localName !== 'Polygon') continue;
        const poly = parsePolygon(child);
        if (poly) wktPolygons.push(poly);
      }
    }
    return wktPolygons.length > 0 ? `MULTIPOLYGON(${wktPolygons.join(',')})` : null;
  }

  return null;
}

// ── GetCapabilities ───────────────────────────────────────────────────────────

export async function getCapabilities(req: Request, res: Response) {
  const estateId = req.wfsUser!.estateId;
  const token = req.query.token as string ?? '';
  const baseUrl = `${req.protocol || 'http'}://${req.get('host')}/wfs?token=${encodeURIComponent(token)}`;

  try {
    const areas = await db
      .select({ id: areasTable.id, name: areasTable.name })
      .from(areasTable)
      .where(eq(areasTable.estateId, estateId));

    const featureTypes = areas.map(a => `
    <FeatureType>
      <Name>area_${a.id}</Name>
      <Title>${escapeXml(a.name)}</Title>
      <DefaultSRS>EPSG:4326</DefaultSRS>
      <Operations>
        <Operation>Query</Operation>
        <Operation>Insert</Operation>
        <Operation>Update</Operation>
      </Operations>
    </FeatureType>
    <FeatureType>
      <Name>stands_${a.id}</Name>
      <Title>Stands – ${escapeXml(a.name)}</Title>
      <DefaultSRS>EPSG:4326</DefaultSRS>
      <Operations>
        <Operation>Query</Operation>
        <Operation>Insert</Operation>
        <Operation>Update</Operation>
        <Operation>Delete</Operation>
      </Operations>
    </FeatureType>`).join('');

    const body = `<?xml version="1.0" encoding="UTF-8"?>
<WFS_Capabilities version="1.1.0"
  xmlns="http://www.opengis.net/wfs"
  xmlns:ows="${OWS_NS}"
  xmlns:xlink="http://www.w3.org/1999/xlink"
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  xsi:schemaLocation="http://www.opengis.net/wfs http://schemas.opengis.net/wfs/1.1.0/wfs.xsd">
  <ows:ServiceIdentification>
    <ows:Title>Hunt Hub WFS</ows:Title>
    <ows:ServiceType>WFS</ows:ServiceType>
    <ows:ServiceTypeVersion>1.1.0</ows:ServiceTypeVersion>
  </ows:ServiceIdentification>
  <ows:OperationsMetadata>
    <ows:Operation name="GetCapabilities">
      <ows:DCP><ows:HTTP><ows:Get xlink:href="${escapeXml(baseUrl)}"/></ows:HTTP></ows:DCP>
    </ows:Operation>
    <ows:Operation name="DescribeFeatureType">
      <ows:DCP><ows:HTTP><ows:Get xlink:href="${escapeXml(baseUrl)}"/></ows:HTTP></ows:DCP>
    </ows:Operation>
    <ows:Operation name="GetFeature">
      <ows:DCP><ows:HTTP><ows:Get xlink:href="${escapeXml(baseUrl)}"/></ows:HTTP></ows:DCP>
    </ows:Operation>
    <ows:Operation name="Transaction">
      <ows:DCP><ows:HTTP><ows:Post xlink:href="${escapeXml(baseUrl)}"/></ows:HTTP></ows:DCP>
    </ows:Operation>
  </ows:OperationsMetadata>
  <FeatureTypeList>
    <Operations>
      <Operation>Query</Operation>
    </Operations>
    ${featureTypes}
  </FeatureTypeList>
</WFS_Capabilities>`;

    sendXml(res, 200, body);
  } catch (err) {
    logError('[wfs:GetCapabilities]', err);
    sendException(res, 'InternalError', 'Server error.', 500);
  }
}

// ── DescribeFeatureType ───────────────────────────────────────────────────────

export function describeFeatureType(req: Request, res: Response) {
  const typeNames = qp(req, 'typeNames') || qp(req, 'typeName') || 'areas';

  const areasXsd = `
  <xs:complexType name="areasType">
    <xs:complexContent>
      <xs:extension base="gml:AbstractFeatureType">
        <xs:sequence>
          <xs:element name="name"    type="xs:string" minOccurs="0"/>
          <xs:element name="geofile" type="gml:MultiSurfacePropertyType" minOccurs="0"/>
        </xs:sequence>
      </xs:extension>
    </xs:complexContent>
  </xs:complexType>
  <xs:element name="areas" type="ms:areasType" substitutionGroup="gml:_Feature"/>`;

  const standsXsd = `
  <xs:complexType name="standsType">
    <xs:complexContent>
      <xs:extension base="gml:AbstractFeatureType">
        <xs:sequence>
          <xs:element name="number"             type="xs:string"/>
          <xs:element name="nickname"           type="xs:string" minOccurs="0"/>
          <xs:element name="status"             type="xs:string" minOccurs="0"/>
          <xs:element name="status_date"        type="xs:date" minOccurs="0"/>
          <xs:element name="location"           type="gml:PointPropertyType" minOccurs="0"/>
          <xs:element name="force_outside_area" type="xs:integer" minOccurs="0"/>
        </xs:sequence>
      </xs:extension>
    </xs:complexContent>
  </xs:complexType>`;

  const types = typeNames.split(',').map(t => t.trim());
  let defs = '';
  for (const t of types) {
    if (t === 'areas' || parseAreaPolygonId(t) !== null)
      defs += areasXsd.replace(/name="areas"/g, `name="${escapeXml(t)}"`) + `\n  <xs:element name="${escapeXml(t)}" type="ms:areasType" substitutionGroup="gml:_Feature"/>`;
    else if (t.startsWith('stands_'))
      defs += standsXsd + `\n  <xs:element name="${escapeXml(t)}" type="ms:standsType" substitutionGroup="gml:_Feature"/>`;
  }

  const body = `<?xml version="1.0" encoding="UTF-8"?>
<xs:schema
  xmlns:xs="http://www.w3.org/2001/XMLSchema"
  xmlns:gml="http://www.opengis.net/gml"
  xmlns:ms="http://mapserver.gis.umn.edu/mapserver"
  elementFormDefault="qualified"
  targetNamespace="http://mapserver.gis.umn.edu/mapserver">
  <xs:import namespace="http://www.opengis.net/gml"
    schemaLocation="http://schemas.opengis.net/gml/3.1.1/base/gml.xsd"/>
  ${defs}
</xs:schema>`;

  sendXml(res, 200, body);
}

// ── GetFeature ────────────────────────────────────────────────────────────────

export async function getFeature(req: Request, res: Response) {
  const estateId = req.wfsUser!.estateId;
  const typeNames = stripNs(qp(req, 'typeNames') || qp(req, 'typeName'));

  try {
    let members = '';

    const areaPolygonId = parseAreaPolygonId(typeNames);
    if (areaPolygonId !== null) {
      const [row] = await db
        .select({
          id: areasTable.id,
          name: areasTable.name,
          gml: sql<string | null>`ST_AsGML(3, geofile, 8, 17)`,
        })
        .from(areasTable)
        .where(and(eq(areasTable.id, areaPolygonId), eq(areasTable.estateId, estateId)))
        .limit(1);

      if (!row) {
        return sendException(res, 'InvalidParameterValue', 'Area not found.', 404);
      }

      if (row.gml) {
        members = `
  <gml:featureMember>
    <ms:${escapeXml(typeNames)} gml:id="${escapeXml(typeNames)}.${row.id}" xmlns:ms="http://mapserver.gis.umn.edu/mapserver">
      <ms:name>${escapeXml(row.name)}</ms:name>
      <ms:geofile>${row.gml}</ms:geofile>
    </ms:${escapeXml(typeNames)}>
  </gml:featureMember>`;
      }
    } else {
      const areaId = parseAreaId(typeNames);
      if (areaId === null) {
        return sendException(res, 'InvalidParameterValue', `Unknown typeNames: ${typeNames}`);
      }

      const [area] = await db
        .select({ id: areasTable.id })
        .from(areasTable)
        .where(and(eq(areasTable.id, areaId), eq(areasTable.estateId, estateId)))
        .limit(1);

      if (!area) {
        return sendException(res, 'InvalidParameterValue', `Area not found.`, 404);
      }

      const rows = await db
        .select({
          id: standsTable.id,
          number: standsTable.number,
          nickname: standsTable.nickname,
          status: standsTable.status,
          statusDate: standsTable.statusDate,
          gml: sql<string | null>`ST_AsGML(3, location, 8, 17)`,
        })
        .from(standsTable)
        .where(eq(standsTable.areaId, areaId));

      for (const row of rows) {
        members += `
  <gml:featureMember>
    <ms:${escapeXml(typeNames)} gml:id="${escapeXml(typeNames)}.${row.id}" xmlns:ms="http://mapserver.gis.umn.edu/mapserver">
      <ms:number>${escapeXml(row.number)}</ms:number>
      ${row.nickname ? `<ms:nickname>${escapeXml(row.nickname)}</ms:nickname>` : ''}
      ${row.status ? `<ms:status>${row.status}</ms:status>` : ''}
      ${row.statusDate ? `<ms:status_date>${row.statusDate}</ms:status_date>` : ''}
      ${row.gml ? `<ms:location>${row.gml}</ms:location>` : ''}
      <ms:force_outside_area>0</ms:force_outside_area>
    </ms:${escapeXml(typeNames)}>
  </gml:featureMember>`;
      }
    }

    const body = `<?xml version="1.0" encoding="UTF-8"?>
<wfs:FeatureCollection
  xmlns:wfs="${WFS_NS}"
  xmlns:gml="${GML_NS}"
  xmlns:ows="${OWS_NS}">
  ${members}
</wfs:FeatureCollection>`;

    sendXml(res, 200, body);
  } catch (err) {
    logError('[wfs:GetFeature]', err);
    sendException(res, 'InternalError', 'Server error.', 500);
  }
}

// ── GET dispatcher ────────────────────────────────────────────────────────────

function qp(req: Request, name: string): string {
  return String(req.query[name] ?? req.query[name.toUpperCase()] ?? req.query[name.toLowerCase()] ?? '');
}

export async function wfsGet(req: Request, res: Response) {
  const request = qp(req, 'request');
  switch (request) {
    case 'GetCapabilities':     return getCapabilities(req, res);
    case 'DescribeFeatureType': return describeFeatureType(req, res);
    case 'GetFeature':          return getFeature(req, res);
    default: {
      return sendException(res, 'OperationNotSupported', `Unsupported request: ${request}`);
    }
  }
}

// ── Transaction ───────────────────────────────────────────────────────────────

/** Who sends the transaction: scopes every query to the estate and signs the audit log. */
type WfsEditor = { estateId: number; userId: number; ip: string | undefined };

type InsertedFeature = { typeName: string; id: number };

class WfsException extends Error {
  constructor(public code: string, message: string) { super(message); }
}

export async function wfsTransaction(req: Request, res: Response) {
  const { id: userId, estateId } = req.wfsUser!;
  const editor: WfsEditor = { estateId, userId, ip: req.ip };

  const operations = parseTransactionOperations(req.body as string);
  if (!operations) return sendException(res, 'InvalidParameter', 'Could not parse XML body.');

  let inserted = 0, updated = 0, deleted = 0;
  const insertedFeatures: InsertedFeature[] = [];

  try {
    for (const op of operations) {
      switch (op.localName) {
        case 'Insert': {
          const features = await handleInsert(op, editor);
          inserted += features.length;
          insertedFeatures.push(...features);
          break;
        }
        case 'Update': updated += await handleUpdate(op, editor); break;
        case 'Delete': deleted += await handleDelete(op, editor); break;
        default: break;
      }
    }
  } catch (err) {
    if (err instanceof WfsException) return sendException(res, err.code, err.message);
    logError('[wfs:Transaction]', err);
    return sendException(res, 'InternalError', 'Server error.', 500);
  }

  sendXml(res, 200, transactionResponse(inserted, updated, deleted, insertedFeatures));
}

/** The Insert/Update/Delete elements of a Transaction, or null if the body isn't XML. */
function parseTransactionOperations(raw: string): Element[] | null {
  let doc: XmlDocument;
  try {
    doc = new DOMParser().parseFromString(raw, 'text/xml') as XmlDocument;
  } catch {
    return null;
  }
  const txEl = doc.documentElement;
  if (!txEl) return null;
  return childElements(txEl as unknown as Element);
}

function transactionResponse(inserted: number, updated: number, deleted: number, insertedFeatures: InsertedFeature[]): string {
  const insertResults = insertedFeatures.length > 0
    ? `\n  <wfs:InsertResults>\n${insertedFeatures.map(f => `    <wfs:Feature><ogc:FeatureId fid="${escapeXml(f.typeName)}.${f.id}"/></wfs:Feature>`).join('\n')}\n  </wfs:InsertResults>`
    : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<wfs:TransactionResponse xmlns:wfs="${WFS_NS}" xmlns:ogc="http://www.opengis.net/ogc" version="1.1.0">
  <wfs:TransactionSummary>
    <wfs:totalInserted>${inserted}</wfs:totalInserted>
    <wfs:totalUpdated>${updated}</wfs:totalUpdated>
    <wfs:totalDeleted>${deleted}</wfs:totalDeleted>
  </wfs:TransactionSummary>${insertResults}
</wfs:TransactionResponse>`;
}

// ── Shared rules for Insert, Update and Delete ────────────────────────────────

/**
 * Nickname, status and status date as sent by QGIS. `undefined` = the
 * attribute was not sent (stays as it is), `null` = sent empty (cleared).
 */
type StandAttributes = { nickname?: string | null; status?: string | null; status_date?: string | null };

function standDetailsFromAttributes(attrs: StandAttributes): StandDetailsInput {
  const status = attrs.status?.trim() || (attrs.status === undefined ? undefined : null);
  if (status && !isStandStatus(status)) {
    throw new WfsException(
      'InvalidParameterValue',
      `Unknown status "${status}". Allowed values: ${STAND_STATUSES.join(', ')}, or empty.`,
    );
  }
  // QGIS may send a date with a time or time zone (2026-11-17Z); only the day counts.
  const statusDate = attrs.status_date?.trim().match(/^\d{4}-\d{2}-\d{2}/)?.[0];
  const parsed = standDetailsSchema.safeParse({ nickname: attrs.nickname, status, statusDate });
  if (!parsed.success) {
    throw new WfsException('InvalidParameterValue', parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(' '));
  }
  return parsed.data;
}

const hasDetails = (d: StandDetailsInput) => d.nickname !== undefined || d.status !== undefined || d.statusDate !== undefined;

type AreaInEstate = { id: number; name: string; hasGeofile: boolean };

/** The area, if it belongs to the editor's estate. */
async function findAreaInEstate(areaId: number, estateId: number): Promise<AreaInEstate | null> {
  const [area] = await db
    .select({ id: areasTable.id, name: areasTable.name, hasGeofile: sql<boolean>`geofile IS NOT NULL` })
    .from(areasTable)
    .where(and(eq(areasTable.id, areaId), eq(areasTable.estateId, estateId)))
    .limit(1);
  return area ?? null;
}

/** The area's boundary polygon in any of the GML forms QGIS sends. */
function findPolygonElement(container: Element): Element | null {
  return getChildElement(container, 'MultiSurface')
    ?? getChildElement(container, 'MultiPolygon')
    ?? getChildElement(container, 'GeometryCollection')
    ?? getChildElement(container, 'Polygon');
}

/** The number at the end of a feature id such as "stands_3.42". */
function parseFeatureId(fid: string): number | null {
  const id = Number(fid.split('.').pop() ?? '');
  return isNaN(id) ? null : id;
}

/** QGIS sends booleans as "1" or "true". */
const isFlagSet = (raw: string | null | undefined) => raw === '1' || raw === 'true';

/**
 * Refuses a stand point outside the area's boundary, unless the user set
 * force_outside_area. Areas without a boundary accept any point.
 */
async function assertInsideArea(area: AreaInEstate, pointGml: string, force: boolean): Promise<void> {
  if (force || !area.hasGeofile) return;
  const [within] = await db
    .select({ ok: sql<boolean>`ST_Within(ST_GeomFromGML(${pointGml}), geofile)` })
    .from(areasTable)
    .where(eq(areasTable.id, area.id));

  if (!within?.ok) {
    throw new WfsException(
      'OutsideArea',
      `Stand point is outside the boundary of "${area.name}". To save it anyway, set the force_outside_area attribute to 1 and save again.`,
    );
  }
}

function standNumberTaken(number: string): WfsException {
  return new WfsException('InvalidParameterValue', `Stand ${number} already exists in this area. Use another number.`);
}

// ── Insert ────────────────────────────────────────────────────────────────────

/** Each child of <Insert> is one feature: an area boundary (area_N) or a stand (stands_N). */
async function handleInsert(op: Element, editor: WfsEditor): Promise<InsertedFeature[]> {
  const features: InsertedFeature[] = [];
  for (const featureEl of childElements(op)) {
    const typeName = featureEl.localName;
    const areaPolygonId = parseAreaPolygonId(typeName);
    const id = areaPolygonId !== null
      ? await insertAreaBoundary(featureEl, areaPolygonId, editor)
      : await insertStand(featureEl, typeName, editor);
    features.push({ typeName, id });
  }
  return features;
}

/** Sets the boundary of an area that has none yet. Returns the area's id. */
async function insertAreaBoundary(featureEl: Element, areaId: number, editor: WfsEditor): Promise<number> {
  const area = await findAreaInEstate(areaId, editor.estateId);
  if (!area) throw new WfsException('InvalidParameter', 'Area not found.');
  if (area.hasGeofile) throw new WfsException('OperationNotSupported', 'Area boundary already exists. Use the editing tools to modify it.');

  const geofileEl = getChildElement(featureEl, 'geofile');
  const geomEl = geofileEl ? findPolygonElement(geofileEl) : null;
  if (!geomEl) throw new WfsException('MissingParameter', 'Geometry is required.');

  const wkt = gmlPolygonToWkt(geomEl);
  if (!wkt) throw new WfsException('InvalidParameter', 'Could not parse geometry.');

  await db
    .update(areasTable)
    .set({ geofile: sql`ST_GeomFromText(${wkt}, 4326)` })
    .where(eq(areasTable.id, areaId));

  await audit({ userId: editor.userId, event: 'area_updated', ip: editor.ip, metadata: { areaId, source: 'wfs' } });
  return area.id;
}

/** Creates a stand in the area named by the type (stands_N). Returns the new stand's id. */
async function insertStand(featureEl: Element, typeName: string, editor: WfsEditor): Promise<number> {
  const areaId = parseAreaId(typeName);
  if (areaId === null) throw new WfsException('InvalidParameter', `Unknown feature type: ${typeName}`);

  const area = await findAreaInEstate(areaId, editor.estateId);
  if (!area) throw new WfsException('InvalidParameter', 'Area not found.');

  // Without a number the stand gets the next "NOT-NAMED-<n>"; it can be renamed later.
  const number = getChildText(featureEl, 'number')?.trim() || await nextUnnamedNumber(db, areaId);
  if (await numberTaken(db, areaId, number)) throw standNumberTaken(number);

  const details = standDetailsFromAttributes({
    nickname: getChildText(featureEl, 'nickname') ?? undefined,
    status: getChildText(featureEl, 'status') ?? undefined,
    status_date: getChildText(featureEl, 'status_date') ?? undefined,
  });

  const locationEl = getChildElement(featureEl, 'location');
  const pointEl = locationEl ? getChildElement(locationEl, 'Point') : null;
  const pointGml = pointEl ? serializeElement(pointEl) : null;
  if (pointGml) await assertInsideArea(area, pointGml, isFlagSet(getChildText(featureEl, 'force_outside_area')));

  const [stand] = await db
    .insert(standsTable)
    .values({
      number,
      areaId,
      ...(pointGml ? { location: sql`ST_GeomFromGML(${pointGml})` } : {}),
    })
    .returning({ id: standsTable.id });
  if (hasDetails(details)) await updateStandDetails(db, editor.estateId, stand.id, details);

  await audit({ userId: editor.userId, event: 'stand_created', ip: editor.ip, metadata: { standId: stand.id, areaId, source: 'wfs' } });
  return stand.id;
}

// ── Update ────────────────────────────────────────────────────────────────────

/**
 * The properties of an <Update>. `values` holds the <Value> of each property;
 * `sent` also lists properties sent without a value (which clear the attribute).
 */
type UpdatedProperties = { values: Record<string, Element>; sent: Set<string> };

function readUpdatedProperties(op: Element): UpdatedProperties {
  const values: Record<string, Element> = {};
  const sent = new Set<string>();
  for (const prop of getElementsByLocalName(op, 'Property')) {
    const nameEl = getChildElement(prop, 'Name');
    const valueEl = getChildElement(prop, 'Value');
    if (nameEl?.textContent) {
      const name = stripNs(nameEl.textContent.trim());
      sent.add(name);
      if (valueEl) values[name] = valueEl;
    }
  }
  return { values, sent };
}

/** The id of the one feature an <Update> changes. */
function readUpdatedFeatureId(op: Element): number {
  const filterEl = getChildElement(op, 'Filter');
  const featureIdEl = filterEl ? getElementsByLocalName(filterEl, 'FeatureId')[0] ?? getElementsByLocalName(filterEl, 'GmlObjectId')[0] : null;
  // WFS 1.1.0: QGIS uses GmlObjectId with gml:id attribute; FeatureId uses fid.
  const fid = featureIdEl?.getAttribute('fid') ?? featureIdEl?.getAttribute('gml:id') ?? featureIdEl?.getAttribute('id');
  if (!fid) throw new WfsException('MissingParameter', 'Filter with FeatureId is required for Update.');

  const featureId = parseFeatureId(fid);
  if (featureId === null) throw new WfsException('InvalidParameter', `Invalid feature id: ${fid}`);
  return featureId;
}

async function handleUpdate(op: Element, editor: WfsEditor): Promise<number> {
  const typeName = stripNs(op.getAttribute('typeName') ?? '');
  const featureId = readUpdatedFeatureId(op);
  const props = readUpdatedProperties(op);

  const areaPolygonId = parseAreaPolygonId(typeName);
  if (areaPolygonId !== null) await updateAreaBoundary(areaPolygonId, props, editor);
  else await updateStand(typeName, featureId, props, editor);
  return 1;
}

/** Renames an area or replaces its boundary. */
async function updateAreaBoundary(areaId: number, { values }: UpdatedProperties, editor: WfsEditor): Promise<void> {
  if (!(await findAreaInEstate(areaId, editor.estateId))) throw new WfsException('NotFound', 'Area not found.');

  const updates: Record<string, unknown> = {};
  if (values['name']) updates.name = values['name'].textContent?.trim();

  const geomEl = values['geofile'] ? findPolygonElement(values['geofile']) : null;
  const wkt = geomEl ? gmlPolygonToWkt(geomEl) : null;
  if (wkt) updates.geofile = sql`ST_GeomFromText(${wkt}, 4326)`;

  if (Object.keys(updates).length > 0) {
    await db.update(areasTable).set(updates).where(eq(areasTable.id, areaId));
    await audit({ userId: editor.userId, event: 'area_updated', ip: editor.ip, metadata: { areaId, source: 'wfs' } });
  }
}

/** Changes a stand's number, position, nickname or status. */
async function updateStand(typeName: string, standId: number, { values, sent }: UpdatedProperties, editor: WfsEditor): Promise<void> {
  const areaId = parseAreaId(typeName);
  if (areaId === null) throw new WfsException('InvalidParameter', `Unknown feature type: ${typeName}`);

  const area = await findAreaInEstate(areaId, editor.estateId);
  if (!area) throw new WfsException('NotFound', 'Area not found.');

  const [stand] = await db
    .select({ id: standsTable.id })
    .from(standsTable)
    .where(and(eq(standsTable.id, standId), eq(standsTable.areaId, areaId)))
    .limit(1);
  if (!stand) throw new WfsException('NotFound', 'Stand not found.');

  const updates: Record<string, unknown> = {};
  const newNumber = values['number']?.textContent?.trim();
  if (newNumber) {
    if (await numberTaken(db, areaId, newNumber, standId)) throw standNumberTaken(newNumber);
    updates.number = newNumber;
  }

  // A Property without a Value (or an empty one) clears the attribute.
  const textOf = (name: string) => (sent.has(name) ? (values[name]?.textContent?.trim() || null) : undefined);
  const details = standDetailsFromAttributes({ nickname: textOf('nickname'), status: textOf('status'), status_date: textOf('status_date') });

  const pointEl = values['location'] ? getChildElement(values['location'], 'Point') : null;
  const pointGml = pointEl ? serializeElement(pointEl) : null;
  if (pointGml) {
    await assertInsideArea(area, pointGml, isFlagSet(values['force_outside_area']?.textContent?.trim()));
    updates.location = sql`ST_GeomFromGML(${pointGml})`;
  }

  const changed = Object.keys(updates).length > 0;
  if (changed) await db.update(standsTable).set(updates).where(eq(standsTable.id, standId));
  if (hasDetails(details)) await updateStandDetails(db, editor.estateId, standId, details);
  if (changed || hasDetails(details)) {
    await audit({ userId: editor.userId, event: 'stand_updated', ip: editor.ip, metadata: { standId, areaId, source: 'wfs' } });
  }
}

// ── Delete ────────────────────────────────────────────────────────────────────

/** Deletes the stands named in the filter. Areas can only be deleted in the web app. */
async function handleDelete(op: Element, editor: WfsEditor): Promise<number> {
  const typeName = stripNs(op.getAttribute('typeName') ?? '');

  if (parseAreaPolygonId(typeName) !== null) {
    throw new WfsException('OperationNotSupported', 'Deleting areas via WFS-T is not allowed. Use the web interface.');
  }

  const areaId = parseAreaId(typeName);
  if (areaId === null) throw new WfsException('InvalidParameter', `Unknown feature type: ${typeName}`);

  // Another estate's area: nothing to delete.
  if (!(await findAreaInEstate(areaId, editor.estateId))) return 0;

  const filterEl = getChildElement(op, 'Filter');
  const featureIdEls = filterEl ? getElementsByLocalName(filterEl, 'FeatureId').concat(getElementsByLocalName(filterEl, 'GmlObjectId')) : [];

  let count = 0;
  for (const fidEl of featureIdEls) {
    const standId = parseFeatureId(fidEl.getAttribute('fid') ?? fidEl.getAttribute('id') ?? '');
    if (standId === null) continue;

    const [stand] = await db
      .select({ id: standsTable.id })
      .from(standsTable)
      .where(and(eq(standsTable.id, standId), eq(standsTable.areaId, areaId)))
      .limit(1);
    if (!stand) continue;

    await db.delete(standsTable).where(eq(standsTable.id, standId));
    await audit({ userId: editor.userId, event: 'stand_deleted', ip: editor.ip, metadata: { standId, areaId, source: 'wfs' } });
    count++;
  }
  return count;
}
