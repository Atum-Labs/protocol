package events

import "bytes"

// EventInstructionTag prefixes the data of the self-CPI Anchor's emit_cpi! makes for each event.
var EventInstructionTag = [8]byte{0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d}

// EventInstructionPayload returns the event an emit_cpi! inner instruction carries, tag and Borsh
// body, in the form the Decode functions read. It reports false for any other instruction.
//
// The data names no program. The caller must check that the program that emits the event executed
// the instruction and that the transaction succeeded: the program refuses this instruction unless
// its own event authority signed, so both together prove who emitted it.
func EventInstructionPayload(data []byte) ([]byte, bool) {
	return bytes.CutPrefix(data, EventInstructionTag[:])
}
