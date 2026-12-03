export interface OrderCreated {
    orderId: string;
    amount: number;
    /** Epoch ms. */
    createdAt: number;
}
