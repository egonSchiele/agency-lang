import { isPlainObject } from "../utils/isPlainObject.js";

export type DoorRequest = { method: string; path: string; body: Record<string, unknown> };
export type Refusal = { status: number; message: string };
export type Prepared = { body: Record<string, unknown> } | { refusal: Refusal };
export type AllowedRoute = { method: string; path: string };
export type PartCheck = (part: Record<string, unknown>) => string | null;
export type FieldMove = { from: string; to: string };
/** One change to a request's body, or a refusal of it. */
export type Reshape = (body: Record<string, unknown>) => Prepared;
export type RequestRules = {
  routes: AllowedRoute[];
  parts: Record<string, PartCheck>;
  moved: FieldMove[];
  refused: string[];
  /** Top-level fields removed without a word: settings another runtime
   *  reads that this one has no use for, sent by clients that serve both. */
  dropped?: string[];
  /** Run last, in order, on a body that passed every other rule. The
   *  first refusal stops them. */
  reshape?: Reshape[];
};

export function anyPart(): null {
  return null;
}

export function dataImagePart(part: Record<string, unknown>): string | null {
  const image = part.image_url;
  if (
    isPlainObject(image) &&
    typeof image.url === "string" &&
    image.url.startsWith("data:image/")
  ) {
    return null;
  }
  return 'An image must be sent as a data:image/ URI. This server does not fetch URLs or open file paths. In Agency code, image("photo.png") sends the file\'s bytes.';
}

function routeRefusal(rules: RequestRules, request: DoorRequest): Refusal | null {
  if (
    rules.routes.some((route) => route.method === request.method && route.path === request.path)
  ) {
    return null;
  }
  const allowed = rules.routes.map((route) => `${route.method} ${route.path}`).join(", ");
  return {
    status: 404,
    message: `This model answers only ${allowed}. This request was ${request.method} ${request.path}.`,
  };
}

function partsRefusal(rules: RequestRules, body: Record<string, unknown>): Refusal | null {
  if (body.messages === undefined) {
    return null;
  }
  if (!Array.isArray(body.messages)) {
    return { status: 400, message: "messages must be an array." };
  }
  for (const message of body.messages) {
    if (!isPlainObject(message)) {
      return { status: 400, message: "Each message must be an object." };
    }
    if (
      message.content === null ||
      message.content === undefined ||
      typeof message.content === "string"
    ) {
      continue;
    }
    if (!Array.isArray(message.content)) {
      return { status: 400, message: "Message content must be text or an array of parts." };
    }
    for (const part of message.content) {
      const type = isPlainObject(part) && typeof part.type === "string" ? part.type : "(missing)";
      const check = Object.hasOwn(rules.parts, type) ? rules.parts[type] : undefined;
      if (check === undefined) {
        return {
          status: 400,
          message: `A message part of type ${type} is not accepted. Accepted: ${Object.keys(rules.parts).join(", ")}.`,
        };
      }
      const reason = check(part);
      if (reason !== null) {
        return { status: 400, message: reason };
      }
    }
  }
  return null;
}

/** Copy the fields being changed; never mutate the caller's request. */
function moveFields(body: Record<string, unknown>, moves: FieldMove[]): Prepared {
  const result = { ...body };
  for (const move of moves) {
    const [parent, child] = move.from.split(".");
    const container = child === undefined ? result : result[parent];
    const key = child ?? parent;
    if (!isPlainObject(container) || !Object.hasOwn(container, key)) {
      continue;
    }
    if (Object.hasOwn(result, move.to) && result[move.to] !== container[key]) {
      return {
        refusal: { status: 400, message: `Conflicting fields ${move.from} and ${move.to}.` },
      };
    }
    result[move.to] = container[key];
    if (child === undefined) {
      delete result[parent];
    } else {
      const remaining = { ...container };
      delete remaining[child];
      if (Object.keys(remaining).length === 0) {
        delete result[parent];
      } else {
        result[parent] = remaining;
      }
    }
  }
  return { body: result };
}

function fieldRefusal(rules: RequestRules, body: Record<string, unknown>): Refusal | null {
  const field = rules.refused.find((key) => Object.hasOwn(body, key));
  return field === undefined
    ? null
    : {
        status: 400,
        message: `The field ${field} is not supported by the server for this model.`,
      };
}

/** Run each step on the body the one before it returned. The first
 *  refusal is the result, and the steps after it do not run. */
function reshapeBody(steps: Reshape[], body: Record<string, unknown>): Prepared {
  let prepared: Prepared = { body };
  for (const step of steps) {
    if ("refusal" in prepared) {
      return prepared;
    }
    prepared = step(prepared.body);
  }
  return prepared;
}

/** Validate the route and message parts, drop and move fields, reject
 *  unsupported fields, then run the reshape steps. */
export function applyRequestRules(rules: RequestRules, request: DoorRequest): Prepared {
  const refusal = routeRefusal(rules, request) ?? partsRefusal(rules, request.body);
  if (refusal !== null) {
    return { refusal };
  }
  const kept = Object.fromEntries(
    Object.entries(request.body).filter(([key]) => !(rules.dropped ?? []).includes(key)),
  );
  const moved = moveFields(kept, rules.moved);
  if ("refusal" in moved) {
    return moved;
  }
  const unsupported = fieldRefusal(rules, moved.body);
  if (unsupported !== null) {
    return { refusal: unsupported };
  }
  return reshapeBody(rules.reshape ?? [], moved.body);
}
