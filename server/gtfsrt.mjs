// GTFS-realtime FeedMessage -> plain objects, keeping only what the board uses.
// Field numbers from gtfs-realtime.proto; 1001 on Alert is the MTA "Mercury"
// extension, whose field 3 is the alert type ("Delays", "Planned - Part Suspended").
import { fields, str } from './pb.mjs';

function stopTimeEvent(buf) {
  for (const [field, value] of fields(buf)) if (field === 2) return value; // time
  return null;
}

function stopTimeUpdate(buf) {
  const update = { stop: null, arrival: null, departure: null };
  for (const [field, value] of fields(buf)) {
    if (field === 4) update.stop = str(value);
    else if (field === 2) update.arrival = stopTimeEvent(value);
    else if (field === 3) update.departure = stopTimeEvent(value);
  }
  update.time = update.arrival ?? update.departure;
  return update;
}

function tripDescriptor(buf) {
  const trip = { tripId: '', routeId: '', startDate: '' };
  for (const [field, value] of fields(buf)) {
    if (field === 1) trip.tripId = str(value);
    else if (field === 3) trip.startDate = str(value);
    else if (field === 5) trip.routeId = str(value);
  }
  return trip;
}

function tripUpdate(buf) {
  let trip = null;
  const stops = [];
  for (const [field, value] of fields(buf)) {
    if (field === 1) trip = tripDescriptor(value);
    else if (field === 2) stops.push(stopTimeUpdate(value));
  }
  return trip && { ...trip, stops: stops.filter((stop) => stop.stop && stop.time) };
}

function translated(buf) {
  const texts = {};
  for (const [field, value] of fields(buf)) {
    if (field !== 1) continue;
    let text = '', lang = '';
    for (const [inner, part] of fields(value)) {
      if (inner === 1) text = str(part);
      else if (inner === 2) lang = str(part);
    }
    texts[lang || 'en'] = text;
  }
  return texts.en ?? Object.values(texts)[0] ?? '';
}

function alert(buf) {
  const result = { periods: [], routes: new Set(), stops: new Set(), header: '', description: '', type: '' };
  for (const [field, value] of fields(buf)) {
    if (field === 1) {
      const period = { start: 0, end: 0 };
      for (const [inner, num] of fields(value)) {
        if (inner === 1) period.start = num;
        else if (inner === 2) period.end = num;
      }
      result.periods.push(period);
    } else if (field === 5) {
      for (const [inner, part] of fields(value)) {
        if (inner === 2) result.routes.add(str(part));
        else if (inner === 5) result.stops.add(str(part));
      }
    } else if (field === 10) result.header = translated(value);
    else if (field === 11) result.description = translated(value);
    else if (field === 1001) {
      for (const [inner, part] of fields(value)) if (inner === 3) result.type = str(part);
    }
  }
  return result;
}

export function decodeFeed(buf) {
  const feed = { timestamp: 0, trips: [], alerts: [] };
  for (const [field, value] of fields(buf)) {
    if (field === 1) {
      for (const [inner, num] of fields(value)) if (inner === 3) feed.timestamp = num;
    } else if (field === 2) {
      let entityId = '';
      for (const [inner, part] of fields(value)) {
        if (inner === 1) entityId = str(part);
        else if (inner === 3) {
          const trip = tripUpdate(part);
          if (trip?.stops.length) feed.trips.push(trip);
        } else if (inner === 5) feed.alerts.push({ id: entityId, ...alert(part) });
      }
    }
  }
  return feed;
}
