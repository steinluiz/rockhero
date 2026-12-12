// Messages the server sends over the wire. They stay in English; the web
// client recognizes them and shows them in the player's language.
export const roomNotFound = "Room not found.";
export const matchAlreadyStarted =
  "The match in this room has already started. Wait for it to end.";
export const roomFull = "The room is full (max. 8).";
export const waitingForPlayers = (names: readonly string[]) =>
  `Waiting for: ${names.join(", ")}.`;
export const reloadPage = "Incompatible version. Please reload the page.";
export const missingChart = "Couldn't find the chart for this song.";
export const serverBusy = "The server is busy. Try again in a moment.";
export const roomLimit =
  "The server has reached its room limit. Try again in a moment.";
export const chartLimit =
  "The server has reached its custom chart limit. Try again in a moment.";
export const queueLimit =
  "Too many messages on this connection. Try again in a moment.";
export const kicked = "The host removed you from the room.";
export const notInMatch = "You're not in a match.";
export const inputsRejected = "Match inputs rejected.";
export const inputsRetry = "Wait to resend the match inputs.";
