import { afterEach, describe, expect, it, vi } from 'vitest';
import { respondWith, sentRequest } from './helpers.js';
import { getFeedbackPage, getItemBidHistory, getItemSellingStatus } from '../src/ebay/trading.js';

const GET_ALL_BIDDERS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<GetAllBiddersResponse>
  <HighestBid>12.34</HighestBid>
  <BidArray>
    <Offer>
      <TimeBid>2026-05-07T12:00:00.000Z</TimeBid>
      <MaxBid>12.34</MaxBid>
      <User><UserID>bidder1</UserID></User>
    </Offer>
  </BidArray>
</GetAllBiddersResponse>`;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('getItemBidHistory', () => {
  it('normalizes Browse API IDs before calling Trading API', async () => {
    const fetchSpy = respondWith(GET_ALL_BIDDERS_XML);

    const result = await getItemBidHistory('v1|12345|0', 'dev-id', 'user-token');

    const sent = sentRequest(fetchSpy);
    expect(sent.body).toContain('<ItemID>12345</ItemID>');
    expect(result.itemId).toBe('12345');
  });

  it('passes through numeric IDs unchanged', async () => {
    const fetchSpy = respondWith(GET_ALL_BIDDERS_XML);

    const result = await getItemBidHistory('67890', 'dev-id', 'user-token');

    const sent = sentRequest(fetchSpy);
    expect(sent.body).toContain('<ItemID>67890</ItemID>');
    expect(result.itemId).toBe('67890');
  });
});

// As eBay answers: no top-level HighestBid, one offer per bidder.
const OFFERS_ONLY_XML = `<?xml version="1.0" encoding="UTF-8"?>
<GetAllBiddersResponse>
  <BidArray>
    <Offer>
      <TimeBid>2026-05-07T12:05:00.000Z</TimeBid>
      <MaxBid currencyID="USD">20.00</MaxBid>
      <User><UserID>later</UserID></User>
    </Offer>
    <Offer>
      <TimeBid>2026-05-07T12:00:00.000Z</TimeBid>
      <MaxBid currencyID="USD">42.50</MaxBid>
      <User><UserID>leader</UserID></User>
    </Offer>
  </BidArray>
</GetAllBiddersResponse>`;

describe('getItemBidHistory price', () => {
  it("takes the current price from the highest offer's MaxBid", async () => {
    respondWith(OFFERS_ONLY_XML);

    const result = await getItemBidHistory('1', 'dev-id', 'user-token');

    expect(result.currentPrice).toBe(42.5);
    expect(result.bids.map((b) => b.bidder)).toEqual(['leader', 'later']);
  });
});

const GET_ITEM_XML = `<?xml version="1.0" encoding="UTF-8"?>
<GetItemResponse xmlns="urn:ebay:apis:eBLBaseComponents">
  <Ack>Success</Ack>
  <Item>
    <ItemID>12345</ItemID>
    <SellingStatus>
      <CurrentPrice currencyID="USD">355.00</CurrentPrice>
      <BidCount>17</BidCount>
      <ListingStatus>Completed</ListingStatus>
    </SellingStatus>
  </Item>
</GetItemResponse>`;

const GET_ITEM_FAILURE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<GetItemResponse xmlns="urn:ebay:apis:eBLBaseComponents">
  <Ack>Failure</Ack>
  <Errors>
    <ShortMessage>Invalid item ID.</ShortMessage>
    <LongMessage>The item ID 99 is invalid or no longer available.</LongMessage>
  </Errors>
</GetItemResponse>`;

describe('getItemSellingStatus', () => {
  it('parses final price, bid count, currency and status from GetItem', async () => {
    const fetchSpy = respondWith(GET_ITEM_XML);

    const ss = await getItemSellingStatus('v1|12345|0', 'user-token');

    const sent = sentRequest(fetchSpy);
    expect(sent.body).toContain('<ItemID>12345</ItemID>');
    expect(sent.callName).toBe('GetItem');
    expect(ss).toMatchObject({
      itemId: '12345',
      listingStatus: 'Completed',
      currentPrice: 355,
      currencyId: 'USD',
      bidCount: 17,
      ack: 'Success',
      errorMessage: null,
    });
  });

  it('surfaces Ack=Failure with the error message and zeroed numbers', async () => {
    respondWith(GET_ITEM_FAILURE_XML);
    const ss = await getItemSellingStatus('99', 'user-token');
    expect(ss.ack).toBe('Failure');
    expect(ss.errorMessage).toContain('invalid or no longer available');
    expect(ss.currentPrice).toBe(0);
    expect(ss.bidCount).toBe(0);
  });
});

const GET_FEEDBACK_XML = `<?xml version="1.0" encoding="UTF-8"?>
<GetFeedbackResponse xmlns="urn:ebay:apis:eBLBaseComponents">
  <Ack>Success</Ack>
  <FeedbackDetailArray>
    <FeedbackDetail>
      <CommentingUser>happybuyer42</CommentingUser>
      <CommentText>Fast shipping, item exactly as described!</CommentText>
      <CommentTime>2026-06-01T15:30:00.000Z</CommentTime>
      <CommentType>Positive</CommentType>
      <ItemID>206299188399</ItemID>
      <Role>Seller</Role>
    </FeedbackDetail>
    <FeedbackDetail>
      <CommentingUser>grumpy_user</CommentingUser>
      <CommentTime>2026-06-02T10:00:00.000Z</CommentTime>
      <CommentType>Neutral</CommentType>
      <ItemID>336571088511</ItemID>
      <Role>Seller</Role>
    </FeedbackDetail>
  </FeedbackDetailArray>
  <PaginationResult>
    <TotalNumberOfPages>1</TotalNumberOfPages>
  </PaginationResult>
</GetFeedbackResponse>`;

const GET_FEEDBACK_FAILURE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<GetFeedbackResponse xmlns="urn:ebay:apis:eBLBaseComponents">
  <Ack>Failure</Ack>
  <Errors><ShortMessage>Invalid user.</ShortMessage></Errors>
</GetFeedbackResponse>`;

describe('getFeedbackPage', () => {
  it('parses detail entries with item linkage; missing text becomes null', async () => {
    const fetchSpy = respondWith(GET_FEEDBACK_XML);

    const page = await getFeedbackPage('tok');

    const sent = sentRequest(fetchSpy);
    expect(sent.callName).toBe('GetFeedback');
    // No userId → no UserID element (token owner's own feedback).
    expect(sent.body).not.toContain('<UserID>');
    expect(sent.body).toContain('<FeedbackType>FeedbackReceivedAsSeller</FeedbackType>');

    expect(page.totalPages).toBe(1);
    expect(page.entries).toEqual([
      {
        itemId: '206299188399',
        commentingUser: 'happybuyer42',
        commentType: 'Positive',
        commentText: 'Fast shipping, item exactly as described!',
        commentTime: '2026-06-01T15:30:00.000Z',
        role: 'Seller',
      },
      {
        itemId: '336571088511',
        commentingUser: 'grumpy_user',
        commentType: 'Neutral',
        commentText: null,
        commentTime: '2026-06-02T10:00:00.000Z',
        role: 'Seller',
      },
    ]);
  });

  it('includes UserID in the request when querying another seller', async () => {
    const fetchSpy = respondWith(GET_FEEDBACK_XML);
    await getFeedbackPage('tok', { userId: 'ryan_5050', page: 2 });
    const { body } = sentRequest(fetchSpy);
    expect(body).toContain('<UserID>ryan_5050</UserID>');
    expect(body).toContain('<PageNumber>2</PageNumber>');
  });

  it('surfaces Ack=Failure with the error message and no entries', async () => {
    respondWith(GET_FEEDBACK_FAILURE_XML);
    const page = await getFeedbackPage('tok', { userId: 'nobody' });
    expect(page.ack).toBe('Failure');
    expect(page.errorMessage).toContain('Invalid user');
    expect(page.entries).toEqual([]);
  });
});
