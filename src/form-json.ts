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
export function snakeCaseKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[-\s]+/g, "_")
    .toLowerCase()
}

// Same rule as the builder's templates: "Date of birth" -> "date_of_birth".
export function fieldNameFromLabel(label: string): string {
  return label
    .replace(/<[^>]*>/g, " ")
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

function givenFieldName(component: unknown): string {
  if (!isObject(component) || !isObject(component.properties)) return ""
  const name = snakeKeys(component.properties).field_name
  return typeof name === "string" ? name.trim() : ""
}

// Answers are stored by name, so two fields labeled "Phone" need two names: phone, phone_2.
function unusedName(base: string, usedNames: Set<string>): string {
  let name = base
  for (let n = 2; usedNames.has(name); n += 1) name = `${base}_${n}`
  return name
}

function shapeComponent(component: unknown, usedIds: Set<string>, usedNames: Set<string>): unknown {
  if (!isObject(component) || typeof component.type !== "string") return component
  const defaults = COMPONENT_DEFAULTS[component.type]
  if (!defaults) return component

  const given = isObject(component.properties) ? snakeKeys(component.properties) : {}
  const properties: Properties = { ...defaults, ...given }

  if (FIELD_TYPES.has(component.type)) {
    const name = typeof properties.field_name === "string" ? properties.field_name.trim() : ""
    if (!name && typeof properties.text === "string") {
      const derived = fieldNameFromLabel(properties.text)
      if (derived) {
        const unused = unusedName(derived, usedNames)
        usedNames.add(unused)
        properties.field_name = unused
      }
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
  // Every given name first, so a derived one can't take a name a later field has. Names given twice
  // are left for the API to refuse: only the caller knows what they should be.
  const usedNames = new Set(form.body.map(givenFieldName).filter(Boolean))
  const body = form.body.map((component) => shapeComponent(component, usedIds, usedNames))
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
  'Field components need properties.field_name (the key submissions are stored under, e.g. "date_of_birth", different for every field), ' +
  'properties.text (the label, HTML) and optionally properties.required; choice types take properties.choices as ["A", "B"]. ' +
  'Checkboxes, Radiobutton and Conditional also take properties.choice_font_size to resize the choices (12px, 14px, 16px, 18px, 20px, 22px, 24px or 28px); omit it for the standard size. ' +
  "Property keys are snake_case. Missing builder properties, ids and the submit button are filled in so the form stays editable in the dashboard. " +
  "Pass the object itself; a JSON-encoded string will be parsed."
