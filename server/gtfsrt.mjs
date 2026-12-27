// GTFS-realtime FeedMessage -> plain objects, keeping only what the board uses.
// Field numbers from gtfs-realtime.proto; 1001 on Alert is the MTA "Mercury"
// extension, whose field 3 is the alert type ("Delays", "Planned - Part Suspended");
// 1005 on StopTimeUpdate is the MTA railroad extension, whose field 1 is the track.
import { fields, str } from './pb.mjs';

function stopTimeEvent(buf) {
  for (const [field, value] of fields(buf)) if (field === 2) return value; // time
  return null;
}

const CANCELED = 3, SKIPPED = 1; // schedule_relationship of a trip and of a stop

function stopTimeUpdate(buf) {
  const update = { stop: null, arrival: null, departure: null, track: '', skipped: false };
  for (const [field, value] of fields(buf)) {
    if (field === 4) update.stop = str(value);
    else if (field === 2) update.arrival = stopTimeEvent(value);
    else if (field === 3) update.departure = stopTimeEvent(value);
    else if (field === 5) update.skipped = value === SKIPPED;
    else if (field === 1005) {
      for (const [inner, part] of fields(value)) if (inner === 1) update.track ||= str(part);
    }
  }
  update.time = update.arrival ?? update.departure;
  return update;
}

function tripDescriptor(buf) {
  const trip = { tripId: '', routeId: '', startDate: '', canceled: false };
  for (const [field, value] of fields(buf)) {
    if (field === 1) trip.tripId = str(value);
    else if (field === 3) trip.startDate = str(value);
    else if (field === 4) trip.canceled = value === CANCELED;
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
  return trip && { ...trip, stops: stops.filter((stop) => stop.stop && stop.time && !stop.skipped) };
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
          if (trip?.stops.length && !trip.canceled) feed.trips.push(trip);
        } else if (inner === 5) feed.alerts.push({ id: entityId, ...alert(part) });
      }
    }
  }
  return feed;
}
