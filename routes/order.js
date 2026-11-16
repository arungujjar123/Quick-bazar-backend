const express = require("express");
const mongoose = require("mongoose");
const Order = require("../models/Order");
const Cart = require("../models/Cart");
const Product = require("../models/Product");
const auth = require("../middleware/auth");
const router = express.Router();

// Checkout ke andar user ko 4xx response dene ke liye (transaction abort karke)
class CheckoutError extends Error {
  constructor(status, body) {
    super(body.message);
    this.status = status;
    this.body = body;
  }
}

// Checkout and create order
// RACE CONDITION FIX: Poora checkout (cart read -> stock kam -> order save ->
// cart clear) ek MongoDB transaction mein chalta hai. Stock har item pe
// atomic `stock >= qty` condition ke saath kam hota hai, isliye do log ek
// saath last item kharidein to sirf ek ka order banega, stock kabhi minus
// nahi hoga, aur koi bhi step fail ho to sab kuch rollback ho jayega.
router.post(["/", "/checkout"], auth, async (req, res) => {
  const session = await mongoose.startSession();
  try {
    let order;

    await session.withTransaction(async () => {
      // Transaction ke andar cart padho: same user ke double-click/2 tabs
      // mein dusri request ko conflict milega, retry pe cart khali milega.
      const cart = await Cart.findOne({ user: req.userId })
        .populate("items.product")
        .session(session);
      if (!cart || cart.items.length === 0)
        throw new CheckoutError(400, { message: "Cart is empty" });

      // Filter out any cart items with null/deleted products
      const validItems = cart.items.filter((item) => item.product !== null);
      if (validItems.length === 0)
        throw new CheckoutError(400, { message: "No valid products in cart" });

      const orderItems = validItems.map((item) => ({
        product: item.product._id,
        quantity: item.quantity,
        price: item.product.price,
        shop: item.product.shop || null,
      }));

      const uniqueShopIds = [
        ...new Set(
          orderItems.filter((i) => i.shop).map((i) => i.shop.toString()),
        ),
      ];
      if (uniqueShopIds.length > 1) {
        throw new CheckoutError(400, {
          message:
            "Cart can contain items from only one shop. Please split orders by shop.",
        });
      }

      // Atomic stock decrement: sirf tab kam hoga jab stock >= qty ho.
      const insufficient = [];
      for (let i = 0; i < orderItems.length; i++) {
        const item = orderItems[i];
        const result = await Product.updateOne(
          { _id: item.product, stock: { $gte: item.quantity } },
          { $inc: { stock: -item.quantity } },
          { session },
        );
        if (result.modifiedCount !== 1) {
          const fresh = await Product.findById(item.product)
            .select("stock")
            .session(session);
          insufficient.push({
            name: validItems[i].product.name,
            available: fresh?.stock || 0,
          });
        }
      }
      if (insufficient.length > 0) {
        // Throw => transaction abort => jo stock kam hua tha woh bhi wapas
        throw new CheckoutError(400, {
          message: "Some items are out of stock",
          items: insufficient,
        });
      }

      const totalAmount = orderItems.reduce(
        (sum, item) => sum + item.price * item.quantity,
        0,
      );

      // Calculate SuperAdmin commission (5%)
      const platform_commission = totalAmount * 0.05;
      const shop_payout = totalAmount - platform_commission;

      order = new Order({
        user: req.userId,
        items: orderItems,
        total_amount: totalAmount,
        platform_commission,
        shop_payout,
        shipping_address: req.body.shipping_address || "",
      });
      await order.save({ session });

      // Clear the cart
      cart.items = [];
      await cart.save({ session });
    });

    res.json(order);
  } catch (err) {
    if (err instanceof CheckoutError) {
      return res.status(err.status).json(err.body);
    }
    res.status(500).json({ message: err.message });
  } finally {
    await session.endSession();
  }
});

// Get user's orders
router.get(["/", "/user"], auth, async (req, res) => {
  try {
    const orders = await Order.find({ user: req.userId }).populate(
      "items.product",
    );

    // Filter out items with null/deleted products
    const cleanedOrders = orders.map((order) => ({
      ...order.toObject(),
      items: order.items.filter((item) => item.product !== null),
      // Recalculate total for orders with deleted products
      total: order.items
        .filter((item) => item.product !== null)
        .reduce((sum, item) => sum + item.product.price * item.quantity, 0),
    }));

    res.json(cleanedOrders);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Delete an order
router.delete("/:orderId", auth, async (req, res) => {
  try {
    const { orderId } = req.params;

    // Find and verify the order belongs to the authenticated user
    const order = await Order.findOne({ _id: orderId, user: req.userId });
    if (!order) {
      return res
        .status(404)
        .json({ message: "Order not found or unauthorized" });
    }

    // Delete the order
    await Order.findByIdAndDelete(orderId);

    res.json({ message: "Order deleted successfully" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// This route handles order creation (checkout) and fetching user orders. It uses auth middleware for security.
module.exports = router;
