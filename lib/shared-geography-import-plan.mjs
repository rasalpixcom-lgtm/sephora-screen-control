const geographyTypes = ["country", "region", "store"];
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value) => typeof value === "string" && value.length > 0;
const isClientId = (value) => isText(value) && value.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
const isCatalogName = (value) => isText(value) && value.length <= 80 && value === value.trim()
  && value.isWellFormed() && !/\p{Cc}/u.test(value);

export function validateSharedGeographyPlan(groups, inventory) {
  if (!Array.isArray(groups) || !Array.isArray(inventory)) {
    throw new Error("The shared location plan and inventory must both contain lists.");
  }

  const inventoryById = new Map();
  for (const row of inventory) {
    if (!isRecord(row) || !geographyTypes.includes(row.type) || !isText(row.id) || !isClientId(row.client_id)
      || !(row.parent_id === null || isText(row.parent_id)) || typeof row.name !== "string"
      || !isText(row.normalized_name) || typeof row.archived !== "boolean") {
      throw new Error("The shared location inventory contains an invalid record.");
    }
    if (row.archived) throw new Error("The shared location plan includes an archived client.");
    if (inventoryById.has(row.id)) throw new Error("The shared location inventory contains a duplicate record.");
    inventoryById.set(row.id, row);
  }

  const groupsByKey = new Map();
  const groupKeysByRecordId = new Map();
  for (const input of groups) {
    if (!isRecord(input)) throw new Error("The shared location plan contains an invalid group.");
    const { type, shared_path: path, suggested_name: name, existing_records: records,
      existing_record_count: recordCount, saved_names: savedNames } = input;
    const depth = geographyTypes.indexOf(type) + 1;
    if (!depth || !Array.isArray(path) || path.length !== depth || !Array.from(path).every(isText)) {
      throw new Error("The shared location plan contains an invalid path.");
    }
    if (!isCatalogName(name) || !Array.isArray(records) || !records.length || recordCount !== records.length || !Array.isArray(savedNames)) {
      throw new Error("The shared location plan is missing a valid label or existing records.");
    }

    const key = JSON.stringify(path);
    const parentKey = depth === 1 ? null : JSON.stringify(path.slice(0, -1));
    const normalizedName = path[depth - 1];
    if (groupsByKey.has(key)) throw new Error("The shared location plan repeats a path.");

    const seenClients = new Set();
    const rows = [];
    for (const record of records) {
      const row = isRecord(record) ? inventoryById.get(record.id) : undefined;
      if (!row || record.client_id !== row.client_id || record.parent_id !== row.parent_id
        || record.saved_name !== row.name || row.type !== type || row.normalized_name !== normalizedName) {
        throw new Error("The shared location plan no longer matches the inventory.");
      }
      if (groupKeysByRecordId.has(row.id)) throw new Error("The shared location plan repeats an inventory record.");
      if (seenClients.has(row.client_id)) throw new Error("A shared path has multiple records for the same client.");
      seenClients.add(row.client_id);
      groupKeysByRecordId.set(row.id, key);
      rows.push(row);
    }
    const actualNames = new Set(rows.map(row => row.name));
    if (savedNames.length !== actualNames.size || new Set(savedNames).size !== actualNames.size ||
      !savedNames.every(savedName => actualNames.has(savedName)) || !actualNames.has(name)) {
      throw new Error("A suggested shared label does not match an existing name in its group.");
    }
    groupsByKey.set(key, { depth, group: { type, key, parentKey, name, normalizedName }, rows });
  }

  if (groupKeysByRecordId.size !== inventoryById.size) {
    throw new Error("The shared location plan does not cover the entire geography inventory.");
  }

  const sorted = [...groupsByKey.values()].sort((left, right) => left.depth - right.depth
    || left.group.key.localeCompare(right.group.key));
  const linksByClient = new Map();
  for (const { group, rows } of sorted) {
    for (const row of rows) {
      const parent = inventoryById.get(row.parent_id);
      if (group.parentKey === null ? row.parent_id !== null
        : !parent || parent.client_id !== row.client_id || groupKeysByRecordId.get(parent.id) !== group.parentKey) {
        throw new Error("A shared path does not match its existing client hierarchy.");
      }

      const links = linksByClient.get(row.client_id) ?? [];
      links.push({ id: row.id, parentId: row.parent_id, groupKey: group.key });
      linksByClient.set(row.client_id, links);
    }
  }

  return { groups: sorted.map(({ group }) => group), linksByClient };
}
