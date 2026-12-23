// Shape a model-written form_json the way the dashboard's form builder stores
// it, shared by the hosted server and the stdio package.
//
// pb_rforms only checks the envelope (`body` is an array of components with a
// known `type`, PPD-9105), so a component with missing properties saves, renders
// and takes submissions, then crashes the dashboard builder with "Application
// error: a client-side exception" when someone opens it to edit. A Submit
// button with no `text` is enough. Filling in the builder's own defaults keeps
// agent-made forms editable.
//
// Defaults mirror paubox-next: SUBMIT_BUTTON_PROPERTIES in
// src/components/FormBuilder/submitButton.ts, the property helpers in
// src/components/Forms/templateSchemas.ts, and each component's index.ts.
// Properties the caller sets always win.
//
// Keys are snake_case because that is what the dashboard stores: its
// ApiService deep-snake_cases request bodies, form_json included, and
// camelCases them again on read. A form holding both `field_name` and
// `fieldName` would collide on that read, so caller keys are snake_cased too.

import { randomUUID } from "crypto"

type Properties = Record<string, unknown>

const LABEL: Properties = {
  label_enabled: true,
  label_position: "Top",
  label_font: "%{defaultFont}",
  label_font_size: "16px",
  label_color: "%{defaultLabelColor}",
  text_align: "left",
  margin: "4px",
  subtext_enabled: false,
  subtext: "",
  required: false,
  text: "",
}

export const SUBMIT_BUTTON_PROPERTIES: Properties = {
  margin: "4px",
  full_width: true,
  button_position: "Center",
  button_color: "%{defaultSelectedColor}",
  label_enabled: true,
  text: "<p><strong>Submit</strong></p>",
  label_position: "Top",
  label_font: "%{defaultFont}",
  label_font_size: "16px",
  label_color: "#fff",
  text_align: "center",
  subtext_enabled: false,
  subtext: "",
}

const CHOICE: Properties = { ...LABEL, choices: [] }

export const COMPONENT_DEFAULTS: Record<string, Properties> = {
  Text: {
    font: "%{defaultFont}",
    font_size: "14px",
    color: "%{defaultLabelColor}",
    text_align: "left",
    margin: "4px",
    text: "",
  },
  Divider: { color: "%{defaultDividerColor}", width: "1px", padding: "4px" },
  TextInput: {
    ...LABEL,
    placeholder_text: "Enter text here",
    input_mask: "Any",
    input_color: "%{defaultInputColor}",
  },
  TextArea: { ...LABEL, placeholder_text: "Enter text here", input_color: "%{defaultInputColor}" },
  Dropdown: CHOICE,
  Checkboxes: CHOICE,
  Radiobutton: CHOICE,
  Conditional: CHOICE,
  FileUpload: LABEL,
  Signature: {
    ...LABEL,
    required: true,
    signature_type: "Drawn Signature",
    placeholder_text: "Draw Your Signature Here",
  },
  Button: SUBMIT_BUTTON_PROPERTIES,
  Logo: {
    margin: "4px",
    width: "100%",
    height: "128px",
    button_position: "Center",
    logo: "%{firstDomain}",
    link: "",
  },
}

// Components whose answer is stored under properties.field_name.
const FIELD_TYPES = new Set([
  "TextInput",
  "TextArea",
  "Dropdown",
  "Checkboxes",
  "Radiobutton",
  "Conditional",
  "FileUpload",
  "Signature",
])
const CHOICE_TYPES = new Set(["Dropdown", "Checkboxes", "Radiobutton", "Conditional"])

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

// lodash snakeCase for the identifier-style keys the builder uses:
// "labelFontSize" -> "label_font_size"; snake_case keys are unchanged.
// Keys come from the caller, so every pattern here must stay linear: the
// second step splits "XMLHttp" -> "XML_Http" with a fixed-width lookahead
// rather than /([A-Z]+)([A-Z][a-z])/, which backtracks quadratically on a long
// run of capitals.
export function snakeCaseKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z])(?=[A-Z][a-z])/g, "$1_")
    .replace(/[-\s]+/g, "_")
    .toLowerCase()
}

// Replaces each "<...>" with a space, exactly as /<[^>]*>/g would, in one
// pass. That regex rescans to the end of the string from every "<" with no
// ">" after it, which is quadratic in the length of caller-supplied labels.
function stripTags(text: string): string {
  let out = ""
  let from = 0
  for (;;) {
    const open = text.indexOf("<", from)
    if (open === -1) break
    const close = text.indexOf(">", open + 1)
    if (close === -1) break
    out += `${text.slice(from, open)} `
    from = close + 1
  }
  return out + text.slice(from)
}

// Same rule as the builder's templates: "Date of birth" -> "date_of_birth".
export function fieldNameFromLabel(label: string): string {
  return stripTags(label)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
}

// The builder stores choices as [{ value, id }]; models tend to send strings.
function normalizeChoices(choices: unknown): unknown {
  if (!Array.isArray(choices)) return choices
  return choices.map((choice, i) =>
    typeof choice === "string" || typeof choice === "number"
      ? { value: String(choice), id: String(i) }
      : choice,
  )
}

function snakeKeys(properties: Properties): Properties {
  const out: Properties = {}
  Object.entries(properties).forEach(([key, value]) => {
    out[snakeCaseKey(key)] = value
  })
  return out
}

function shapeComponent(component: unknown, usedIds: Set<string>): unknown {
  if (!isObject(component) || typeof component.type !== "string") return component
  const defaults = COMPONENT_DEFAULTS[component.type]
  if (!defaults) return component

  const given = isObject(component.properties) ? snakeKeys(component.properties) : {}
  const properties: Properties = { ...defaults, ...given }

  if (FIELD_TYPES.has(component.type)) {
    const name = typeof properties.field_name === "string" ? properties.field_name.trim() : ""
    if (!name && typeof properties.text === "string") {
      const derived = fieldNameFromLabel(properties.text)
      if (derived) properties.field_name = derived
    }
  }
  if (CHOICE_TYPES.has(component.type)) {
    properties.choices = normalizeChoices(properties.choices)
  }

  let id = typeof component.id === "string" && component.id.trim() ? component.id : ""
  if (!id || usedIds.has(id)) id = randomUUID().slice(0, 12)
  usedIds.add(id)

  return { ...component, id, properties }
}

// Leaves anything that isn't a `{ body: [...] }` form alone, so pb_rforms
// still returns its own error for a wrong envelope.
export function applyFormBuilderDefaults(form: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(form.body)) return form
  const usedIds = new Set<string>()
  const body = form.body.map((component) => shapeComponent(component, usedIds))
  // Without a Button the form can't be submitted; the builder adds one too.
  const hasButton = body.some((c) => isObject(c) && c.type === "Button")
  if (!hasButton) {
    body.push({
      type: "Button",
      id: randomUUID().slice(0, 12),
      properties: { ...SUBMIT_BUTTON_PROPERTIES },
    })
  }
  return { ...form, body }
}

export const FORM_JSON_DESCRIPTION =
  'Form schema (form_json) as a JSON object: {"body": [components]}, each component {"type", "id", "properties"}. ' +
  "Types: Text (heading or paragraph; properties.text is HTML, e.g. \"<p><strong>Intake</strong></p>\"), Divider, " +
  "TextInput, TextArea, Dropdown, Checkboxes, Radiobutton, FileUpload, Signature, Logo, Button (the submit button). " +
  'Field components need properties.field_name (the key submissions are stored under, e.g. "date_of_birth"), ' +
  'properties.text (the label, HTML) and optionally properties.required; choice types take properties.choices as ["A", "B"]. ' +
  "Property keys are snake_case. Missing builder properties, ids and the submit button are filled in so the form stays editable in the dashboard. " +
  "Pass the object itself; a JSON-encoded string will be parsed."
