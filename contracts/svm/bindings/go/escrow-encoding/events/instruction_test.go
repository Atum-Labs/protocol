package events

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"slices"
	"testing"
)

// Anchor defines the tag as the first eight bytes of sha256("anchor:event"), byte reversed.
func TestEventInstructionTag_IsAnchors(t *testing.T) {
	sum := sha256.Sum256([]byte("anchor:event"))
	want := sum[:8]
	slices.Reverse(want)
	if !bytes.Equal(EventInstructionTag[:], want) {
		t.Fatalf("EventInstructionTag = %x, want %x", EventInstructionTag, want)
	}
}

func TestEventInstructionPayload_FeedsTheDecoders(t *testing.T) {
	event := tagged(FulfilledDiscriminator, fulfillmentBody())
	payload, ok := EventInstructionPayload(tagged(EventInstructionTag, event))
	if !ok {
		t.Fatal("an emit_cpi! instruction was not recognised")
	}
	got, err := DecodeFulfillment(payload)
	if err != nil {
		t.Fatalf("DecodeFulfillment: %v", err)
	}
	want, err := DecodeFulfillment(event)
	if err != nil {
		t.Fatalf("DecodeFulfillment of the log form: %v", err)
	}
	if got != want {
		t.Errorf("decoded %+v from the instruction, %+v from the log", got, want)
	}
}

func TestEventInstructionPayload_RefusesOtherInstructions(t *testing.T) {
	flipped := EventInstructionTag
	flipped[7] ^= 0x01
	for name, data := range map[string][]byte{
		"empty":                {},
		"part of the tag":      EventInstructionTag[:7],
		"one tag byte changed": tagged(flipped, fulfillmentBody()),
		"an event with no tag": tagged(FulfilledDiscriminator, fulfillmentBody()),
	} {
		if _, ok := EventInstructionPayload(data); ok {
			t.Errorf("%s: read as an event instruction", name)
		}
	}
}

// A delivery cut short must stay an error: read as a miss, it would say no delivery happened.
func TestEventInstructionPayload_AShortEventIsTruncated(t *testing.T) {
	data := tagged(EventInstructionTag, FulfilledDiscriminator[:])
	payload, ok := EventInstructionPayload(data)
	if !ok {
		t.Fatal("an emit_cpi! instruction was not recognised")
	}
	if _, err := DecodeFulfillment(payload); !errors.Is(err, ErrTruncated) {
		t.Fatalf("err = %v, want ErrTruncated", err)
	}
}
