import {
  applyFormBuilderDefaults,
  COMPONENT_DEFAULTS,
  fieldNameFromLabel,
  SUBMIT_BUTTON_PROPERTIES,
} from '../lib/form-json'
import { createFormsClient, normalizeFormJson } from '../lib/paubox-forms'

type Component = { type: string; id: string; properties: Record<string, unknown> }
const body = (form: Record<string, unknown>) => form.body as Component[]

describe('applyFormBuilderDefaults', () => {
  it('fills the builder properties a model leaves out, keeping what it set', () => {
    const out = applyFormBuilderDefaults({
      body: [
        { type: 'TextInput', id: 'a', properties: { fieldName: 'email', text: '<p>Email</p>', required: true } },
        { type: 'Button', id: 'b', properties: {} },
      ],
    })
    const [input, button] = body(out)
    expect(input.properties).toEqual({
      ...COMPONENT_DEFAULTS.TextInput,
      fieldName: 'email',
      text: '<p>Email</p>',
      required: true,
    })
    expect(input.properties.margin).toBe('4px')
    expect(input.properties.subtext).toBe('')
    // The seeded-form crash: a Button with no text broke the dashboard builder.
    expect(button.properties).toEqual(SUBMIT_BUTTON_PROPERTIES)
    expect(button.properties.text).toBe('<p><strong>Submit</strong></p>')
  })

  it('lets caller properties override defaults', () => {
    const out = applyFormBuilderDefaults({
      body: [{ type: 'Button', id: 'b', properties: { text: '<p>Send</p>', buttonColor: '#000' } }],
    })
    expect(body(out)[0].properties).toMatchObject({ text: '<p>Send</p>', buttonColor: '#000', fullWidth: true })
  })

  it('adds a submit button when the body has none', () => {
    const out = applyFormBuilderDefaults({ body: [{ type: 'Text', id: 'h', properties: { text: '<p>Hi</p>' } }] })
    const items = body(out)
    expect(items).toHaveLength(2)
    expect(items[1].type).toBe('Button')
    expect(items[1].properties).toEqual(SUBMIT_BUTTON_PROPERTIES)
    expect(items[1].id).toMatch(/\S/)
  })

  it('gives every component a unique id', () => {
    const out = applyFormBuilderDefaults({
      body: [
        { type: 'TextInput', properties: { fieldName: 'a' } },
        { type: 'TextInput', id: 'x', properties: { fieldName: 'b' } },
        { type: 'TextInput', id: 'x', properties: { fieldName: 'c' } },
        { type: 'Button', id: 'btn' },
      ],
    })
    const ids = body(out).map((c) => c.id)
    expect(ids[1]).toBe('x')
    expect(ids[3]).toBe('btn')
    expect(new Set(ids).size).toBe(4)
    ids.forEach((id) => expect(id).toMatch(/\S/))
  })

  it('derives fieldName from the label when it is missing', () => {
    const out = applyFormBuilderDefaults({
      body: [
        { type: 'TextInput', id: 'a', properties: { text: '<p>Date of birth</p>' } },
        { type: 'TextInput', id: 'b', properties: { fieldName: 'kept', text: '<p>Other</p>' } },
        { type: 'Button', id: 'c' },
      ],
    })
    expect(body(out)[0].properties.fieldName).toBe('date_of_birth')
    expect(body(out)[1].properties.fieldName).toBe('kept')
  })

  it('turns string choices into the builder { value, id } shape', () => {
    const out = applyFormBuilderDefaults({
      body: [
        { type: 'Radiobutton', id: 'r', properties: { fieldName: 'pref', choices: ['Morning', { value: 'Evening', id: 'e' }] } },
        { type: 'Button', id: 'b' },
      ],
    })
    expect(body(out)[0].properties.choices).toEqual([
      { value: 'Morning', id: '0' },
      { value: 'Evening', id: 'e' },
    ])
  })

  it('leaves unknown types and non-body forms for pb_rforms to reject', () => {
    const legacy = { fields: [{ name: 'x' }] }
    expect(applyFormBuilderDefaults(legacy)).toBe(legacy)
    const out = applyFormBuilderDefaults({ body: [{ type: 'Bogus', id: 'z' }, { type: 'Button', id: 'b' }] })
    expect(body(out)[0]).toEqual({ type: 'Bogus', id: 'z' })
  })

  it('keeps other top-level keys such as design', () => {
    const out = applyFormBuilderDefaults({ body: [], design: { backgroundColor: '#fff' } })
    expect(out.design).toEqual({ backgroundColor: '#fff' })
  })
})

describe('fieldNameFromLabel', () => {
  it('matches the builder template slug rule', () => {
    expect(fieldNameFromLabel('<p>Legal first name</p>')).toBe('legal_first_name')
    expect(fieldNameFromLabel('Medical record number (MRN)')).toBe('medical_record_number_mrn')
  })
})

describe('form writes apply builder defaults', () => {
  it('normalizeFormJson fills defaults after parsing a string', () => {
    const out = normalizeFormJson('{"body":[{"type":"Button","id":"b"}]}')
    expect(body(out)[0].properties).toEqual(SUBMIT_BUTTON_PROPERTIES)
  })

  it('createForm and updateForm send the filled-in form_json', async () => {
    const calls: Array<{ data?: unknown }> = []
    const http = async (config: { data?: unknown }) => {
      calls.push(config)
      return { status: 200, data: { id: '11111111-2222-4333-8444-555555555555' } }
    }
    const client = createFormsClient({ apiKey: 'k', http } as never)
    const formJson = { body: [{ type: 'TextInput', id: 'a', properties: { fieldName: 'name' } }] }
    await client.createForm({ title: 'T', formJson, customerId: 1 } as never)
    await client.updateForm('11111111-2222-4333-8444-555555555555', { formJson } as never)
    calls.forEach((call) => {
      const sent = (call.data as { form_json: Record<string, unknown> }).form_json
      const items = body(sent)
      expect(items[0].properties.margin).toBe('4px')
      expect(items[items.length - 1].type).toBe('Button')
    })
  })
})
