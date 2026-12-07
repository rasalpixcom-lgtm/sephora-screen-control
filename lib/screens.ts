import type { Display, Entity, Member, Selection } from "@/lib/store";

export function toggleSelectedScreen(selection: Selection, id: string): Selection {
  const screenIds = selection.screenIds?.includes(id)
    ? selection.screenIds.filter(screenId => screenId !== id)
    : [...(selection.screenIds ?? []), id];
  return { ...selection, screenIds: screenIds.length ? screenIds : null };
}

export function selectionAfterPlaceMove(selection: Selection, place: Entity, parent: Entity, entities: Entity[]): Selection {
  if (place.type === "store" && parent.type === "region" && parent.parentId && selection.storeId === place.id) {
    const oldCountryId = entities.find(item => item.id === place.parentId)?.parentId;
    // Only replace qualifiers that matched the location before the move.
    if ((selection.regionId && selection.regionId !== place.parentId)
      || (selection.countryId && selection.countryId !== oldCountryId)) return selection;
    return {
      ...selection,
      ...(selection.regionId && { regionId: parent.id }),
      ...(selection.countryId && { countryId: parent.parentId }),
    };
  }

  if (place.type === "region" && parent.type === "country" && selection.countryId === place.parentId
    && (selection.regionId === place.id
      || entities.some(item => item.type === "store" && item.id === selection.storeId && item.parentId === place.id))) {
    return { ...selection, countryId: parent.id };
  }

  return selection;
}

export function screensFor(state: { entities: Entity[]; members: Member[]; display: Display }, selection: Selection) {
  if (selection.screenIds === null) return [];
  const byId = new Map(state.entities.map((item) => [item.id, item]));
  const groupScreens = selection.groupId ? new Set(state.members.filter((member) => member.groupId === selection.groupId).map((member) => member.screenId)) : null;
  const selectedScreens = selection.screenIds?.length ? new Set(selection.screenIds) : null;
  return state.entities.filter((item) => {
    if (item.type !== "screen") return false;
    const location = byId.get(item.parentId || "");
    const region = byId.get(location?.parentId || "");
    if (selection.countryId && region?.parentId !== selection.countryId) return false;
    if (selection.regionId && region?.id !== selection.regionId) return false;
    if (selection.storeId && location?.id !== selection.storeId) return false;
    if (groupScreens && !groupScreens.has(item.id)) return false;
    if (selectedScreens && !selectedScreens.has(item.id)) return false;
    return true;
  });
}
